/*
 * AeroLab — UI, rendering and the main loop.
 * Depends on: Colormaps (colormaps.js), LBM (lbm.js), GpuLBM (lbm-gpu.js), WorkerLBM (lbm-worker.js),
 * Geometry (geometry.js), Mesh (mesh.js), View3D (view3d.js), and for the 3D wind tunnel
 * Voxel (voxel.js), LBM3D (lbm3d.js), GpuLBM3D (lbm3d-gpu.js), Flow3D (flow3d.js).
 *
 * A "rig" is one tunnel: its solver, geometry, drawing layer, averages and canvases.
 * Rig A always runs; rig B only in Compare A/B mode (same model and wind, its own setup).
 *
 * Three modes: 2D (side-slice simulation), 3D view (the same 2D simulation shown on a plane
 * through the 3D car) and 3D wind (rig A runs the true 3D solver on the graphics card;
 * r.is3D is set and the 3D-specific branches below take over).
 */
{
  'use strict';

  const { PART, PART_NAMES, TEMPLATES } = Geometry;
  // Grid widths per resolution setting. The GPU can afford roughly twice the cells.
  const GRIDS = { cpu: { eco: 200, low: 240, medium: 320, high: 400 }, gpu: { eco: 240, low: 320, medium: 480, high: 640 } };
  // 3D wind tunnel: grid cells along the car's length
  const CELLS3 = { eco: 32, low: 40, medium: 56, high: 72 };
  const QUALITY_NAME = { eco: 'Eco', low: 'Fast', medium: 'Balanced', high: 'Detailed' };
  const gpuOK = typeof GpuLBM !== 'undefined' && GpuLBM.isSupported();
  const gpuSoftware = gpuOK && GpuLBM.isSoftware();
  const RHO_AIR = 1.225; // kg/m³
  const NU_AIR = 1.5e-5; // m²/s
  const SPEED_RANGE = 1.6; // colour scale tops out at 1.6 × wind speed
  const SETTLE_TIME = 2.2; // how many model-lengths the air must travel before numbers count
  const SETTLE_TIME_3D = 3.5; // the 3D wake takes longer to settle
  const PN = 1300; // smoke particles per tunnel
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const minus = (s) => String(s).replace(/^-/, '−');

  const store = {
    get(k, d) { try { const v = localStorage.getItem('aerolab.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem('aerolab.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  };

  // ---------- state ----------
  const S = Object.assign({
    tpl: 'f1', speed: 250, angle: 0, moving: true, view: 'speed', particles: true, streamlines: false,
    quality: 'medium', gpu: gpuOK && !gpuSoftware, compare: false, editing: 'A', mode3d: false,
    wind3d: false, yaw: 0, slice: 'cloud', slicePos: 50,
  }, store.get('settings', {}));
  if (!S.cloudIntro) { S.slice = 'cloud'; S.cloudIntro = true; }   // v0.6.1: the 3D cloud is the new default
  if (!['cloud', 'side', 'top', 'cross', 'off'].includes(S.slice)) S.slice = 'cloud';
  if (!TEMPLATES[S.tpl]) S.tpl = 'f1';
  if (!GRIDS.cpu[S.quality]) S.quality = 'medium';
  if (S.editing !== 'B') S.editing = 'A';
  const useGPU = () => S.gpu && gpuOK;
  const params = { A: store.get('params', {}), B: store.get('paramsB', {}) };
  const P = (key) => (params[key][S.tpl] = Object.assign({}, TEMPLATES[S.tpl].defaults, params[key][S.tpl]));
  let runs = store.get('runs', []);
  let tool = 'probe', running = true;

  const saveSettings = () => store.set('settings', S);
  const saveParams = () => { store.set('params', params.A); store.set('paramsB', params.B); };
  const partName = (k) => (TEMPLATES[S.tpl].partNames || {})[k] || PART_NAMES[k];
  /** Real width used for force estimates (imported models scale with their length). */
  const widthOf = (key) => { const t = TEMPLATES[S.tpl]; return Math.round((t.widthOf ? t.widthOf(P(key)) : t.width) * 100) / 100; };
  const latticeSpeed = (kmh) => 0.05 + (kmh - 60) / 280 * 0.07;

  // ---------- rigs ----------
  function makeRig(key) {
    const wrap = document.createElement('div');
    wrap.className = 'tunnel';
    wrap.dataset.tool = 'probe';
    wrap.innerHTML = `<canvas></canvas><canvas></canvas><canvas></canvas>
      <div class="hud"><div class="model"><b><span class="tag">${key}</span><span class="nm"></span></b><span class="wind"></span></div>
      <div class="status" data-s="wait">Settling…</div></div><div class="probe" hidden></div><div class="banner" hidden></div>`;
    $('tunnels').appendChild(wrap);
    const [cField, cTrail, cTop] = wrap.querySelectorAll('canvas');
    const r = {
      key, wrap, cField, cTrail, cTop,
      fctx: cField.getContext('2d'), tctx: cTrail.getContext('2d'), octx: cTop.getContext('2d'),
      nm: wrap.querySelector('.nm'), wind: wrap.querySelector('.wind'), status: wrap.querySelector('.status'),
      probe: wrap.querySelector('.probe'), banner: wrap.querySelector('.banner'),
      sim: null, pl: null, prims: [], bbox: null, draw: null, parts: [],
      avg: { fx: new Float64Array(8), fy: new Float64Array(8), fz: new Float64Array(8), w: 0 },
      is3D: false, flow: null, g: null, box3: null, lastRebuild: 0,
      since: 0, history: [], histAcc: 0, spf: 8, lines: null, needsRebuild: false, sceneVer: 0, v3: null, v3Ver: -1,
      img: null, buf: null, off: null, offCtx: null,
      px: new Float32Array(PN), py: new Float32Array(PN), page: new Uint16Array(PN), painting: false,
    };
    new ResizeObserver(() => { if (r.sim) { sizeCanvases(r); clearTrails(r); } }).observe(wrap);
    bindPointer(r);
    return r;
  }
  const rigs = {};
  const active = () => (S.compare ? [rigs.A, rigs.B] : [rigs.A]);
  const editKey = () => (S.compare ? S.editing : 'A');

  const workerOK = typeof WorkerLBM !== 'undefined' && WorkerLBM.isSupported();
  /** Grid size for a rig: the base width from the resolution setting, longer when there is a car ahead. */
  function makeSolver(r, Make, base) {
    const ny = Math.round(base * 0.375);
    const { pl } = Geometry.scene(TEMPLATES[S.tpl], P(r.key), base, ny);
    r.base = base;
    return new Make(pl.nx, ny);
  }
  function newSim(r) {
    leave3D(r);
    if (S.wind3d && r.key === 'A' && r.v3) { newSim3D(r); return; }
    if (r.sim && r.sim.destroy) r.sim.destroy();
    r.sim = null;
    if (useGPU()) {
      try { r.sim = makeSolver(r, GpuLBM, GRIDS.gpu[S.quality]); } catch (err) {
        console.warn('GPU solver failed, using the CPU solver', err);
        S.gpu = false; syncGpuToggle();
      }
    }
    if (!r.sim && workerOK) {
      try { r.sim = makeSolver(r, WorkerLBM, GRIDS.cpu[S.quality]); } catch (err) { console.warn('Worker failed, running on the main thread', err); }
    }
    if (!r.sim) r.sim = makeSolver(r, LBM, GRIDS.cpu[S.quality]);
    r.wrap.style.aspectRatio = `${r.sim.nx} / ${r.sim.ny}`;
    r.draw = new Int8Array(r.sim.N);
    r.spf = 8; r.img = null; r.lines = null;
    applyWind(r);
    rebuild(r);
    r.sim.reset();
    resetAverages(r);
    initParticles(r);
    sizeCanvases(r);
    clearTrails(r);
    r.banner.hidden = true;
  }
  function dropSim(r) { leave3D(r); if (r.sim && r.sim.destroy) r.sim.destroy(); r.sim = null; }

  // ---------- 3D wind tunnel ----------
  const gpu3dReason = (() => {
    if (typeof GpuLBM3D === 'undefined' || typeof Flow3D === 'undefined') return 'the 3D solver did not load';
    try { return GpuLBM3D.unsupportedReason(document.createElement('canvas').getContext('webgl2')); } catch { return 'WebGL2 is not available'; }
  })();
  const latticeSpeed3 = (kmh) => Math.min(0.1, latticeSpeed(kmh));
  const FLOW_MODE = { speed: 0, pressure: 1, vorticity: 2 }, SLICE_AXIS = { cross: 0, top: 1, side: 2, off: -1, cloud: -2 };
  function applyFlowSettings(r) {
    if (!r.flow) return;
    r.flow.mode = FLOW_MODE[S.view] ?? 0;
    r.flow.smoke = S.particles;
    r.flow.slice = { axis: SLICE_AXIS[S.slice], t: S.slicePos / 100 };
  }
  function leave3D(r) {
    if (!r.is3D) return;
    if (r.flow) { r.flow.destroy(); r.flow = null; }
    if (r.v3) { r.v3.attachFlow(null); r.v3Ver = -1; }
    if (r.sim && r.sim.destroy) r.sim.destroy();
    r.sim = null; r.is3D = false;
  }
  function newSim3D(r) {
    if (r.sim && r.sim.destroy) r.sim.destroy();
    r.sim = null;
    const tpl = TEMPLATES[S.tpl], sc = Voxel.scene3D(S.tpl, tpl, P(r.key));
    const g = Voxel.gridFor(sc.pos, sc.span, CELLS3[S.quality]);
    try { r.sim = new GpuLBM3D(r.v3.gl, g.nx, g.ny, g.nz); } catch (err) {
      console.warn('3D solver failed', err);
      if (S.quality !== 'eco') { toast('Not enough graphics memory for that grid; using Eco.'); S.quality = 'eco'; setPressed($('qualSeg'), 'q', 'eco'); saveSettings(); newSim3D(r); return; }
      toast(`3D wind could not start: ${err.message}`);
      S.wind3d = false; saveSettings();
      r.is3D = false; r.sim = null;
      setMode('3d');
      return;
    }
    r.is3D = true; r.g = g;
    r.draw = new Int8Array(0); r.spf = 4; r.lines = null;
    r.wrap.style.aspectRatio = '';
    applyWind(r);
    rebuild3D(r, sc, g);
    r.sim.reset();
    resetAverages(r);
    r.flow = new Flow3D(r.v3, r.sim, g, r.box3, { particles: S.lowPower ? 12288 : 32768 });
    r.flow.lowPower = !!S.lowPower;
    applyFlowSettings(r);
    r.v3.attachFlow(r.flow);
    r.banner.hidden = true;
  }
  /** Re-voxelise the car for the 3D tunnel (restarts the solver if the tunnel's size changes). */
  function rebuild3D(r, sc, g) {
    const tpl = TEMPLATES[S.tpl];
    sc = sc || Voxel.scene3D(S.tpl, tpl, P(r.key));
    g = g || Voxel.gridFor(sc.pos, sc.span, CELLS3[S.quality]);
    if (g.nx !== r.sim.nx || g.ny !== r.sim.ny || g.nz !== r.sim.nz) { newSim3D(r); return; }
    const cells = Voxel.voxelize(sc.pos, sc.part, g);
    const box = Voxel.measure(cells, g);
    if (!(box.x1 >= 0)) Object.assign(box, { x0: g.nx * 0.3, x1: g.nx * 0.5, y1: 4, z0: g.nz * 0.4, z1: g.nz * 0.6, area: 1, length: 1 });
    r.g = g; r.box3 = box;
    r.bbox = { x0: box.x0, x1: box.x1, y0: 1, y1: box.y1 };
    const seen = new Set();
    for (const c of cells) if (c >= 2) seen.add(c);
    r.parts = [...seen].sort();
    r.sim.setCells(cells);
    r.sceneVer++;
    r.v3.setScene(`wind-${S.tpl}-${r.sceneVer}`, { pos: sc.pos, col: sc.col, sliceZ: 0 }, { x0: g.x0, x1: g.x0 + g.nx * g.s, y0: 0, y1: g.ny * g.s }, sc.span);
    if (r.flow) { r.flow.g = g; r.flow.box = box; r.flow._sliceKey = ''; r.flow.resetSmoke(); }
    r.lastRebuild = performance.now();
    resetAverages(r);
  }

  function applyWind(r) {
    if (r.is3D) r.sim.setInlet(latticeSpeed3(S.speed), S.yaw * Math.PI / 180, S.angle * Math.PI / 180);
    else r.sim.setInlet(latticeSpeed(S.speed), S.angle * Math.PI / 180);
    r.sim.movingGround = S.moving;
    resetAverages(r);
  }

  /** Re-rasterise the model (and the user's drawing) without restarting the airflow. */
  function rebuild(r) {
    if (r.is3D) { rebuild3D(r); return; }
    const tpl = TEMPLATES[S.tpl], sim = r.sim;
    const sc = Geometry.scene(tpl, P(r.key), r.base, sim.ny);
    if (sc.pl.nx !== sim.nx) { newSim(r); return; } // the car ahead changes the tunnel length
    r.pl = sc.pl;
    r.prims = sc.prims;
    const { cells } = Geometry.rasterize(r.prims, r.pl);
    const d = r.draw;
    for (let i = 0; i < cells.length; i++) {
      if (d[i] === 1 && cells[i] === 0) cells[i] = PART.DRAWN;
      else if (d[i] === -1 && cells[i] >= 2) cells[i] = 0;
    }
    Geometry.sealPockets(cells, sim.nx, sim.ny);
    r.bbox = Geometry.bodyBox(cells, sim.nx, sim.ny);
    r.mask = r.prims.some((pr) => pr.kind === 'tris') ? maskImage(cells, sim.nx, sim.ny) : null;
    r.sceneVer++;
    const seen = new Set();
    for (const c of cells) if (c >= 2) seen.add(c);
    r.parts = [...seen].sort();
    sim.setCells(cells);
    resetAverages(r);
  }

  function resetAverages(r) {
    r.avg.fx.fill(0); r.avg.fy.fill(0); r.avg.fz.fill(0); r.avg.w = 0;
    r.since = 0; r.history = []; r.histAcc = 0; r.done = false;
    if (r.sim) r.sim.readForces();
  }

  function settleSteps(r) {
    if (r.is3D) return Math.round(SETTLE_TIME_3D * (P(r.key).carAhead ? r.box3.x1 : r.box3.x1 - r.box3.x0 + 1) / r.sim.speed);
    if (!r.bbox) return Math.round(SETTLE_TIME * r.sim.nx * 0.4 / r.sim.speed);
    // with a car ahead, its wake has to reach and pass the measured car too
    const len = r.bbox.x1 - (r.pl.lead != null ? r.base * 0.05 : r.bbox.x0) + 1;
    return Math.round(SETTLE_TIME * len / r.sim.speed);
  }

  function absorbForces(r, n) {
    const F = r.sim.readForces();
    if (!F.steps || r.since < 250) return; // nothing new yet, or still in the start-up pressure wave
    const a = r.avg.w === 0 ? 1 : 1 - Math.exp(-F.steps / 700);
    for (let k = 0; k < 8; k++) {
      r.avg.fx[k] += a * (F.fx[k] - r.avg.fx[k]);
      r.avg.fy[k] += a * (F.fy[k] - r.avg.fy[k]);
      if (F.fz) r.avg.fz[k] += a * (F.fz[k] - r.avg.fz[k]);
    }
    r.avg.w = 1;
    r.histAcc += F.steps;
    if (r.histAcc >= 40) {
      r.histAcc = 0;
      const c = coefficients(r);
      r.history.push([c.cd, c.cdown]);
      if (r.history.length > 400) r.history.shift();
    }
  }

  /** Time-averaged results, as coefficients and as real-world estimates. */
  function coefficients(r) {
    if (r.is3D) return coefficients3D(r);
    const tpl = TEMPLATES[S.tpl], sim = r.sim;
    const u0 = sim.speed, q = 0.5 * u0 * u0;
    const H = r.bbox ? r.bbox.y1 - r.bbox.y0 + 1 : 1, L = r.bbox ? r.bbox.x1 - r.bbox.x0 + 1 : 1;
    const v = S.speed / 3.6, qReal = 0.5 * RHO_AIR * v * v;
    const toN = (f) => f / q * r.pl.s * qReal * widthOf(r.key);
    let fx = 0, fy = 0;
    const parts = r.parts.map((k) => {
      const leader = k === PART.LEADER; // the car ahead is shown but not counted
      if (!leader) { fx += r.avg.fx[k]; fy += r.avg.fy[k]; }
      return { k, leader, drag: toN(r.avg.fx[k]), down: toN(r.avg.fy[k]) };
    });
    return { cd: fx / (q * H), cdown: fy / (q * L), drag: toN(fx), down: toN(fy), parts, v };
  }

  /**
   * 3D: coefficients per frontal area (the usual car convention), y is up so downforce = −fy,
   * side force +z = towards the car's left. Real forces: C × ½ρv² × frontal area.
   */
  function coefficients3D(r) {
    const u0 = r.sim.speed, q = 0.5 * u0 * u0, A = Math.max(1, r.box3.area), s = r.g.s;
    const v = S.speed / 3.6, qReal = 0.5 * RHO_AIR * v * v;
    const toN = (f) => f / q * s * s * qReal;
    let fx = 0, fy = 0, fz = 0;
    const parts = r.parts.map((k) => {
      const leader = k === PART.LEADER;
      if (!leader) { fx += r.avg.fx[k]; fy += r.avg.fy[k]; fz += r.avg.fz[k]; }
      return { k, leader, drag: toN(r.avg.fx[k]), down: toN(-r.avg.fy[k]), side: toN(r.avg.fz[k]) };
    });
    return { cd: fx / (q * A), cdown: -fy / (q * A), cs: fz / (q * A), drag: toN(fx), down: toN(-fy), side: toN(fz), parts, v, area: A * s * s };
  }

  /** The six headline numbers, signed so that "lift mode" (airfoil) reads naturally. */
  function metrics(r) {
    const c = coefficients(r), lift = !!TEMPLATES[S.tpl].liftMode;
    const s = lift ? -1 : 1;
    const down = s * c.down;
    return { c, cd: c.cd, cl: s * c.cdown, eff: Math.abs(c.drag) > 1e-9 ? down / c.drag : 0, drag: c.drag, down, power: c.drag * c.v / 1000, side: c.side || 0, ready: r.avg.w > 0 };
  }

  // ---------- main loop ----------
  let frameNo = 0, stepCounter = 0, rateT = performance.now(), stepsPerSec = 0;
  let lastWork = 0;
  function frame(now) {
    // Low power: at most ~30 frames a second
    if (S.lowPower && now - lastWork < 31) { requestAnimationFrame(frame); return; }
    lastWork = now;
    const list = active();
    // 3D re-voxelising takes ~0.1 s, so while a slider is dragged it runs at most 4× a second
    for (const r of list) if (r.needsRebuild && (!r.is3D || now - r.lastRebuild > 250)) { rebuild(r); r.needsRebuild = false; }
    if (running) {
      for (const r of list) {
        if (r.sim.unstable || r.done) continue;
        const t0 = performance.now();
        let n = 0;
        if (r.sim.isGPU) {
          // GPU: queue a batch, then start a non-blocking copy back. Shrink the batch when the
          // GPU hasn't finished last frame's copy yet, grow it while there is headroom.
          n = Math.max(1, Math.round(r.spf));
          r.sim.step(n);
          const st = r.sim.sync();
          const dt = (performance.now() - t0) * list.length;
          const cap = S.lowPower ? (r.is3D ? 16 : 100) : (r.is3D ? 60 : 400);
          r.spf = st === 'pending' || dt > 18 ? Math.max(1, r.spf * 0.85) : dt < 11 ? Math.min(cap, r.spf * 1.1 + 1) : Math.min(cap, r.spf);
        } else if (r.sim.isAsync) {
          n = r.sim.pump(); // Web Worker: steps that finished since the last frame
        } else {
          const budget = S.lowPower ? 7 : 13;
          do { r.sim.step(1); n++; } while (performance.now() - t0 < budget / list.length && n < 40);
        }
        r.since += n;
        if (r === list[0]) stepCounter += n;
        absorbForces(r, n);
        if (r.is3D) { if (r.flow) r.flow.advance(n); } else if (S.particles) advanceParticles(r, n);
      }
    }
    if (now - rateT > 1000) { stepsPerSec = stepCounter * 1000 / (now - rateT); stepCounter = 0; rateT = now; updateChips(); }
    // when every tunnel is done (low power), redraw only if the camera moved, or twice a second
    const idle = S.lowPower && list.every((r) => r.done || r.sim.unstable);
    for (const r of list) {
      if (idle) {
        const cam = (r.v3 && S.mode3d ? JSON.stringify(r.v3.cam) : '') + r.wrap.clientWidth + 'x' + r.wrap.clientHeight;
        if (cam === r.idleCam && now - (r.idleDrawn || 0) < 500) continue;
        r.idleCam = cam; r.idleDrawn = now;
      }
      if (r.is3D) { r.v3.render(); continue; }
      renderField(r);
      if (S.streamlines && frameNo % 8 === 0) traceStreamlines(r);
      if (S.particles) renderParticles(r);
      if (S.mode3d && r.v3) render3D(r); else renderTop(r);
    }
    if (frameNo % 6 === 0) { updateResults(); updateStatus(); }
    if (frameNo % 30 === 0) drawChart();
    frameNo++;
    requestAnimationFrame(frame);
  }

  // ---------- canvases ----------
  function sizeCanvases(r) {
    const dpr = S.lowPower ? 1 : Math.min(2, window.devicePixelRatio || 1);
    // 2D canvases keep the grid's own shape, even when the tunnel box is 16:9 for the 3D view
    const w = Math.max(1, Math.round(r.wrap.clientWidth * dpr)), h = Math.max(1, Math.round(w * r.sim.ny / r.sim.nx));
    for (const c of [r.cField, r.cTrail, r.cTop]) if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  }

  function renderField(r) {
    const { nx, ny, cell, ux, uy, rho } = r.sim;
    if (!r.img || r.img.width !== nx) {
      r.off = document.createElement('canvas'); r.off.width = nx; r.off.height = ny;
      r.offCtx = r.off.getContext('2d');
      r.img = r.offCtx.createImageData(nx, ny);
      r.buf = new Uint32Array(r.img.data.buffer);
    }
    const buf = r.buf, u0 = r.sim.speed;
    const ROAD = Colormaps.pack(30, 34, 40), SOLID = 0 /* transparent: the car is drawn on top, and the 3D view shows the car through it */, DRAWN = Colormaps.pack(255, 92, 70);
    const solid = (c) => (c === 1 ? ROAD : c === PART.DRAWN ? DRAWN : SOLID);
    if (S.view === 'speed') {
      const lut = Colormaps.speed, k = 255 / (SPEED_RANGE * u0);
      for (let i = 0; i < nx * ny; i++) {
        if (cell[i]) { buf[i] = solid(cell[i]); continue; }
        const s = Math.sqrt(ux[i] * ux[i] + uy[i] * uy[i]) * k;
        buf[i] = lut[s > 255 ? 255 : s | 0];
      }
    } else if (S.view === 'pressure') {
      const lut = Colormaps.div, k = 127.5 / (3 * 0.5 * u0 * u0 * 1.1);
      for (let i = 0; i < nx * ny; i++) {
        if (cell[i]) { buf[i] = solid(cell[i]); continue; }
        const t = 127.5 + (rho[i] - 1) * k;
        buf[i] = lut[t < 0 ? 0 : t > 255 ? 255 : t | 0];
      }
    } else {
      const lut = Colormaps.div, k = 127.5 / (0.09 * u0);
      for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        if (cell[i]) { buf[i] = solid(cell[i]); continue; }
        let w = 0;
        if (x > 0 && x < nx - 1 && y > 0 && y < ny - 1) w = (uy[i + 1] - uy[i - 1] - ux[i + nx] + ux[i - nx]) * 0.5;
        const t = 127.5 + w * k;
        buf[i] = lut[t < 0 ? 0 : t > 255 ? 255 : t | 0];
      }
    }
    r.offCtx.putImageData(r.img, 0, 0);
    r.fctx.imageSmoothingEnabled = true;
    r.fctx.imageSmoothingQuality = 'high';
    r.fctx.drawImage(r.off, 0, 0, r.cField.width, r.cField.height);
  }

  function renderTop(r) {
    const { octx, cTop, sim } = r;
    const k = cTop.width / sim.nx, W = cTop.width, H = cTop.height;
    octx.clearRect(0, 0, W, H);
    const roadY = (sim.ny - 1) * k;
    octx.fillStyle = '#1e2228';
    octx.fillRect(0, roadY, W, H - roadY);
    octx.strokeStyle = 'rgba(255,255,255,.28)';
    octx.lineWidth = Math.max(1, k * 0.25);
    octx.setLineDash([k * 6, k * 6]);
    octx.lineDashOffset = S.moving ? -((sim.steps * sim.speed * k) % (k * 12)) : 0;
    octx.beginPath(); octx.moveTo(0, roadY + k * 0.5); octx.lineTo(W, roadY + k * 0.5); octx.stroke();
    octx.setLineDash([]);
    if (S.streamlines && r.lines) {
      octx.strokeStyle = 'rgba(255,255,255,.55)';
      octx.lineWidth = Math.max(1, k * 0.32);
      octx.beginPath();
      for (const ln of r.lines) for (let j = 0; j < ln.length; j += 2) { if (j === 0) octx.moveTo(ln[0] * k, ln[1] * k); else octx.lineTo(ln[j] * k, ln[j + 1] * k); }
      octx.stroke();
    }
    drawModel(r, k);
  }

  function drawModel(r, k) {
    const { octx, pl } = r;
    const toPx = ([x, y]) => { const [cx, cy] = pl.toCell(x, y); return [cx * k, cy * k]; };
    const path = (pts) => { octx.beginPath(); pts.forEach((p, i) => { const [a, b] = toPx(p); if (i) octx.lineTo(a, b); else octx.moveTo(a, b); }); octx.closePath(); };
    const top = r.bbox ? r.bbox.y0 * k : 0, bottom = (r.sim.ny - 1) * k;
    const body = octx.createLinearGradient(0, top, 0, bottom);
    body.addColorStop(0, '#eef1f4'); body.addColorStop(1, '#8e97a2');
    const order = { 3: 0, 2: 1, 4: 2, 5: 2 };
    const kind = (pr) => pr.orig ?? pr.part; // the car ahead keeps what each piece was
    const list = r.prims.slice().sort((a, b) => (order[kind(a)] ?? 3) - (order[kind(b)] ?? 3));
    octx.lineJoin = 'round';
    for (const pr of list) {
      octx.globalAlpha = pr.part === PART.LEADER ? 0.6 : 1;
      if (pr.kind === 'poly') {
        path(pr.pts);
        octx.fillStyle = kind(pr) === PART.BODY ? body : '#f3f5f7';
        octx.fill();
        octx.strokeStyle = 'rgba(0,0,0,.45)'; octx.lineWidth = Math.max(1, k * 0.15); octx.stroke();
      } else if (pr.kind === 'circle') {
        const [cx, cy] = toPx([pr.cx, pr.cy]), rad = pr.r / pl.s * k;
        if (kind(pr) === PART.WHEEL) {
          const base = octx.globalAlpha;
          octx.globalAlpha = 0.92 * base;
          octx.fillStyle = '#121418'; octx.beginPath(); octx.arc(cx, cy, rad, 0, 7); octx.fill();
          octx.strokeStyle = '#4a515b'; octx.lineWidth = Math.max(1, rad * 0.08); octx.beginPath(); octx.arc(cx, cy, rad * 0.62, 0, 7); octx.stroke();
          octx.fillStyle = '#9aa2ac'; octx.beginPath(); octx.arc(cx, cy, rad * 0.14, 0, 7); octx.fill();
          octx.globalAlpha = base;
        } else {
          octx.fillStyle = body; octx.beginPath(); octx.arc(cx, cy, rad, 0, 7); octx.fill();
          octx.strokeStyle = 'rgba(0,0,0,.45)'; octx.lineWidth = Math.max(1, k * 0.15); octx.stroke();
        }
      } else if (pr.kind === 'loops') {
        octx.beginPath();
        for (const l of pr.loops) l.forEach((p, i) => { const [a, b] = toPx(p); if (i) octx.lineTo(a, b); else octx.moveTo(a, b); });
        octx.fillStyle = body; octx.fill('evenodd');
        octx.strokeStyle = 'rgba(0,0,0,.45)'; octx.lineWidth = Math.max(1, k * 0.15); octx.stroke();
      } else if (pr.kind === 'tris' && r.mask) {
        octx.imageSmoothingEnabled = true;
        octx.drawImage(r.mask, 0, 0, r.cTop.width, r.cTop.height);
      } else if (pr.kind === 'stroke' && pr.w > 0) {
        octx.strokeStyle = pr.visualOnly ? '#b9c0c8' : '#dfe3e8';
        octx.lineWidth = Math.max(2, pr.w / pl.s * k);
        octx.lineCap = 'round';
        octx.beginPath();
        pr.pts.forEach((p, i) => { const [a, b] = toPx(p); if (i) octx.lineTo(a, b); else octx.moveTo(a, b); });
        octx.stroke();
      }
    }
    octx.globalAlpha = 1;
  }

  /** A light picture of the body cells, used to draw an imported model's full outline. */
  function maskImage(cells, nx, ny) {
    const c = document.createElement('canvas');
    c.width = nx; c.height = ny;
    const ctx = c.getContext('2d'), img = ctx.createImageData(nx, ny), d = new Uint32Array(img.data.buffer);
    const col = Colormaps.pack(214, 219, 225);
    for (let i = 0; i < cells.length; i++) if (cells[i] === PART.BODY) d[i] = col;
    ctx.putImageData(img, 0, 0);
    return c;
  }

  // ---------- 3D view ----------
  const view3dOK = typeof View3D !== 'undefined' && View3D.isSupported();
  function render3D(r) {
    const tpl = TEMPLATES[S.tpl], pl = r.pl, sim = r.sim;
    if (r.v3Ver !== r.sceneVer) {
      r.v3Ver = r.sceneVer;
      const model = tpl.imported ? Mesh.transform3D(tpl.mesh, P(r.key)) : View3D.extrude(S.tpl, r.prims);
      const tunnel = { x0: -pl.x0 * pl.s, x1: (sim.nx - pl.x0) * pl.s, y0: -pl.s, y1: (sim.ny - 1) * pl.s };
      r.v3.setScene(`${S.tpl}-${r.key}-${r.sceneVer}`, model, tunnel, pl.span);
    }
    r.v3.updateTexture(r.off, S.particles ? r.cTrail : null, S.streamlines ? r.lines : null, sim.nx, sim.ny);
    r.v3.render();
  }
  /** '2d', '3d' (the 2D simulation shown on the 3D car) or 'wind' (the true 3D simulation). */
  function setMode(mode) {
    if (mode !== '2d' && !view3dOK) { toast('3D needs WebGL2, which this browser doesn\'t have.'); mode = '2d'; }
    if (mode === 'wind' && gpu3dReason) { toast(`3D wind needs a graphics card with WebGL2: ${gpu3dReason}.`); mode = '3d'; }
    if (mode === 'wind' && S.compare) setCompare(false);
    const on = mode !== '2d';
    S.mode3d = on; S.wind3d = mode === 'wind'; saveSettings();
    setPressed($('modeSeg'), 'mode', mode);
    $('btnResetView').hidden = !on;
    for (const r of Object.values(rigs)) {
      if (on && !r.v3) {
        try { r.v3 = new View3D(r.wrap); } catch (err) { console.warn(err); toast('Could not start the 3D view.'); setMode('2d'); return; }
      }
      r.v3Ver = -1;
      r.wrap.classList.toggle('mode3d', on);
      r.probe.hidden = true;
    }
    document.body.classList.toggle('wind3d', S.wind3d);
    for (const id of ['yawCtl', 'sliceCtl', 'explain3d']) $(id).hidden = !S.wind3d;
    $('explain2d').hidden = S.wind3d;
    for (const id of ['streamTog', 'toolSeg', 'btnClearDraw']) $(id).hidden = on;
    $('btnCompare').disabled = S.wind3d;
    $('angleHint').textContent = S.wind3d ? 'Air arriving from below (+) or above (−), like a crest or a gust.'
      : 'Air arriving from below (+) or above (−), like a crest or a gust. Crosswind: switch to 3D wind.';
    $('particlesLbl').firstChild.textContent = S.wind3d ? 'Smoke (from a rake ahead of the car) ' : 'Smoke particles ';
    if (S.wind3d) autoPick3D();
    if (rigs.A.sim && S.wind3d !== rigs.A.is3D) newSim(rigs.A);
    updateHud(); updateChips(); renderLegend(); updateResults();
  }
  $('modeSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-mode]'); if (b) setMode(b.dataset.mode); });
  $('btnResetView').addEventListener('click', () => { for (const r of Object.values(rigs)) if (r.v3) r.v3.resetCamera(); });

  // ---------- streamlines ----------
  function traceStreamlines(r) {
    const sim = r.sim, { nx, ny, cell } = sim;
    const seeds = 30, out = [];
    for (let s = 0; s < seeds; s++) {
      let x = 1.2, y = 2 + (ny - 5) * (s + 0.5) / seeds;
      const ln = [x, y];
      const step = Math.max(0.9, nx / 360);
      for (let j = 0; j < nx * 3 / step; j++) {
        const v = sim.sampleVelocity(x, y);
        if (!v) break;
        const m = Math.hypot(v[0], v[1]);
        if (m < 1e-5) break;
        x += v[0] / m * step; y += v[1] / m * step;
        if (x < 0 || y < 0 || x >= nx || y >= ny || cell[(y | 0) * nx + (x | 0)]) break;
        if (j % 2 === 0) ln.push(x, y);
      }
      out.push(ln);
    }
    r.lines = out;
  }

  // ---------- smoke particles ----------
  function spawn(r, i, anywhere) {
    const { nx, ny, cell } = r.sim;
    for (let t = 0; t < 20; t++) {
      const x = anywhere ? Math.random() * nx : Math.random() * 2;
      const y = 1 + Math.random() * (ny - 3);
      if (!cell[(y | 0) * nx + (x | 0)]) { r.px[i] = x; r.py[i] = y; r.page[i] = 0; return; }
    }
    r.px[i] = 0.5; r.py[i] = ny / 2; r.page[i] = 0;
  }
  function initParticles(r) { for (let i = 0; i < PN; i++) { spawn(r, i, true); r.page[i] = (Math.random() * 400) | 0; } }
  function advanceParticles(r, n) {
    const { nx, ny, cell, ux, uy } = r.sim, { px, py, page } = r;
    const life = Math.round(900 * nx / 320);
    for (let i = 0; i < PN; i++) {
      const ix = px[i] | 0, iy = py[i] | 0;
      if (ix < 0 || iy < 0 || ix >= nx || iy >= ny - 1) { spawn(r, i, false); continue; }
      const c = iy * nx + ix;
      if (cell[c] || ++page[i] > life) { spawn(r, i, false); continue; }
      px[i] += ux[c] * n; py[i] += uy[c] * n;
    }
  }
  function clearTrails(r) { r.tctx.clearRect(0, 0, r.cTrail.width, r.cTrail.height); }
  function renderParticles(r) {
    const { tctx, cTrail } = r, k = cTrail.width / r.sim.nx;
    tctx.globalCompositeOperation = 'destination-out';
    tctx.fillStyle = 'rgba(0,0,0,0.09)';
    tctx.fillRect(0, 0, cTrail.width, cTrail.height);
    tctx.globalCompositeOperation = 'source-over';
    tctx.fillStyle = 'rgba(255,255,255,0.6)';
    const d = Math.max(1, Math.min(3, k * 0.32 * r.sim.nx / 320));
    for (let i = 0; i < PN; i++) tctx.fillRect(r.px[i] * k - d / 2, r.py[i] * k - d / 2, d, d);
  }

  // ---------- probe & drawing ----------
  function bindPointer(r) {
    const t = r.wrap;
    const cellAt = (e) => {
      const b = t.getBoundingClientRect();
      return [(e.clientX - b.left) / b.width * r.sim.nx, (e.clientY - b.top) / b.height * r.sim.ny, e.clientX - b.left, e.clientY - b.top, b];
    };
    const paint = (cx, cy) => {
      const R = 2.6 * r.sim.nx / 320, { nx, ny } = r.sim, val = tool === 'draw' ? 1 : -1;
      for (let y = Math.floor(cy - R); y <= cy + R; y++) for (let x = Math.floor(cx - R); x <= cx + R; x++) {
        if (x < 0 || y < 0 || x >= nx || y >= ny - 1) continue;
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= R * R) r.draw[y * nx + x] = val;
      }
      r.needsRebuild = true;
    };
    t.addEventListener('pointerdown', (e) => {
      if (tool === 'probe' || !r.sim || S.mode3d) return;
      r.painting = true;
      t.setPointerCapture(e.pointerId);
      const [cx, cy] = cellAt(e);
      paint(cx, cy);
    });
    t.addEventListener('pointerup', () => { r.painting = false; });
    t.addEventListener('pointercancel', () => { r.painting = false; });
    t.addEventListener('pointerleave', () => { r.probe.hidden = true; });
    t.addEventListener('pointermove', (e) => {
      if (!r.sim || S.mode3d) { r.probe.hidden = true; return; }
      const [cx, cy, mx, my, b] = cellAt(e);
      if (r.painting) { paint(cx, cy); return; }
      if (tool !== 'probe') { r.probe.hidden = true; return; }
      const sim = r.sim, ix = cx | 0, iy = cy | 0;
      if (ix < 0 || iy < 0 || ix >= sim.nx || iy >= sim.ny) { r.probe.hidden = true; return; }
      const i = iy * sim.nx + ix, c = sim.cell[i];
      const [xm, ym] = r.pl.toMetres(cx, cy);
      let html;
      if (c === 1) html = '<b>Road</b>';
      else if (c >= 2) html = `<b>${esc(partName(c))}</b>`;
      else {
        const sp = Math.hypot(sim.ux[i], sim.uy[i]) / sim.speed * S.speed;
        const cp = (sim.rho[i] - 1) / 3 / (0.5 * sim.speed * sim.speed);
        html = `<b>${Math.round(sp)} km/h</b><br>Pressure Cp ${minus(cp.toFixed(2))}`;
      }
      r.probe.innerHTML = `${html}<br><span style="color:#97a0ab">${minus(xm.toFixed(2))} m along · ${minus(ym.toFixed(2))} m up</span>`;
      r.probe.hidden = false;
      const flip = mx > b.width - 170;
      r.probe.style.left = `${flip ? mx - 170 : mx}px`;
      r.probe.style.top = `${Math.min(my, b.height - 70)}px`;
    });
  }

  // ---------- controls ----------
  function setPressed(container, attr, value) {
    for (const b of container.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset[attr] === value));
  }

  function renderModels() {
    const groups = {};
    for (const [id, t] of Object.entries(TEMPLATES)) (groups[t.group] = groups[t.group] || []).push([id, t]);
    $('models').innerHTML = Object.entries(groups).map(([g, list]) => `<div class="lbl">${esc(g)}</div>` +
      list.map(([id, t]) => `<button data-id="${id}" aria-pressed="${id === S.tpl}">${esc(t.name)}</button>`).join('')).join('');
  }
  $('models').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-id]');
    if (!b || b.dataset.id === S.tpl) return;
    S.tpl = b.dataset.id; saveSettings();
    for (const r of active()) { r.draw.fill(0); rebuild(r); r.sim.reset(); resetAverages(r); clearTrails(r); initParticles(r); }
    renderModels(); renderSetup(); updateHud();
  });

  function fmtCtl(c, v) { return `${minus(v)} ${c.unit}`.replace(' °', '°'); }
  function renderSetup() {
    const tpl = TEMPLATES[S.tpl], key = editKey(), p = P(key);
    $('editSeg').hidden = !S.compare;
    setPressed($('editSeg'), 'edit', key);
    $('setup').innerHTML = tpl.controls.map((c) => {
      const hint = c.hint ? `<div class="hint">${esc(c.hint)}</div>` : '';
      if (c.type === 'toggle') return `<label class="tog">${esc(c.label)} <input type="checkbox" data-k="${c.key}" ${p[c.key] ? 'checked' : ''}></label>${hint}`;
      if (c.type === 'number') {
        return `<div class="ctl"><div class="row"><label for="c_${c.key}">${esc(c.label)}</label></div>
          <input class="num-in" type="number" id="c_${c.key}" data-k="${c.key}" min="${c.min}" max="${c.max}" step="${c.step}" value="${p[c.key] || ''}" placeholder="e.g. 0.27" inputmode="decimal">${hint}</div>`;
      }
      if (c.type === 'choice') {
        return `<div class="ctl"><div class="row"><span>${esc(c.label)}</span></div><div class="seg" style="--n:${c.options.length}" role="group" aria-label="${esc(c.label)}">` +
          c.options.map(([v, l]) => `<button data-k="${c.key}" data-v="${esc(v)}" aria-pressed="${p[c.key] === v}">${esc(l)}</button>`).join('') + `</div>${hint}</div>`;
      }
      return `<div class="ctl"><div class="row"><label for="c_${c.key}">${esc(c.label)}</label><output id="o_${c.key}">${fmtCtl(c, p[c.key])}</output></div>
        <input type="range" id="c_${c.key}" data-k="${c.key}" min="${c.min}" max="${c.max}" step="${c.step}" value="${p[c.key]}">${hint}</div>`;
    }).join('');
    const pres = tpl.presets ? Object.keys(tpl.presets) : [];
    $('presets').innerHTML = pres.map((n) => `<button class="btn small" data-preset="${esc(n)}">${esc(n)}</button>`).join('') +
      '<button class="btn small" data-preset="">Default setup</button>' +
      (S.compare ? `<button class="btn small" data-copy="1">Copy ${key === 'A' ? 'A to B' : 'B to A'}</button>` : '');
  }
  function paramChanged() { saveParams(); rigs[editKey()].needsRebuild = true; }
  $('setup').addEventListener('input', (e) => {
    const k = e.target.dataset.k;
    if (!k || e.target.tagName !== 'INPUT') return;
    const c = TEMPLATES[S.tpl].controls.find((x) => x.key === k);
    if (c.type === 'number') { const v = +e.target.value; P(editKey())[k] = Number.isFinite(v) ? Math.min(c.max, Math.max(c.min, v)) : 0; saveParams(); return; }
    P(editKey())[k] = c.type === 'toggle' ? e.target.checked : +e.target.value;
    if (c.type === 'range') $('o_' + k).textContent = fmtCtl(c, P(editKey())[k]);
    paramChanged();
  });
  $('setup').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    P(editKey())[b.dataset.k] = b.dataset.v;
    setPressed(b.parentElement, 'v', b.dataset.v);
    paramChanged();
  });
  $('presets').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const tpl = TEMPLATES[S.tpl], key = editKey();
    if (b.dataset.copy) {
      const other = key === 'A' ? 'B' : 'A';
      params[other][S.tpl] = { ...P(key) };
      saveParams(); rigs[other].needsRebuild = true;
      toast(`Setup ${key} copied to ${other}`);
      return;
    }
    params[key][S.tpl] = Object.assign({}, tpl.defaults, b.dataset.preset ? tpl.presets[b.dataset.preset] : {});
    renderSetup(); paramChanged();
  });
  $('editSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-edit]'); if (!b) return;
    S.editing = b.dataset.edit; saveSettings(); renderSetup(); updateResults();
  });

  function setCompare(on) {
    S.compare = on; saveSettings();
    document.body.classList.toggle('comparing', on);
    $('btnCompare').setAttribute('aria-pressed', String(on));
    rigs.B.wrap.hidden = !on;
    if (on) {
      if (!params.B[S.tpl]) params.B[S.tpl] = { ...P('A') };
      newSim(rigs.B);
    } else {
      dropSim(rigs.B);
      S.editing = 'A';
    }
    renderSetup(); updateHud(); updateResults(); drawChart();
  }
  $('btnCompare').addEventListener('click', () => setCompare(!S.compare));

  const speedIn = $('speed'), angleIn = $('angle'), yawIn = $('yaw');
  const yawText = (v) => (v ? `${Math.abs(v)}° from the ${v > 0 ? 'right' : 'left'}` : 'none');
  function syncWindInputs() {
    speedIn.value = S.speed; angleIn.value = S.angle; yawIn.value = S.yaw;
    $('yawOut').textContent = yawText(S.yaw);
    $('speedOut').textContent = `${S.speed} km/h`;
    $('angleOut').textContent = `${S.angle > 0 ? '+' : ''}${minus(S.angle)}°`;
    $('moving').checked = S.moving;
  }
  const windChanged = () => { syncWindInputs(); for (const r of active()) applyWind(r); updateHud(); updateChips(); renderLegend(); saveSettings(); };
  speedIn.addEventListener('input', () => { S.speed = +speedIn.value; windChanged(); });
  angleIn.addEventListener('input', () => { S.angle = +angleIn.value; windChanged(); });
  yawIn.addEventListener('input', () => { S.yaw = +yawIn.value; windChanged(); });
  $('sliceSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-slice]'); if (!b) return;
    S.slice = b.dataset.slice; setPressed($('sliceSeg'), 'slice', S.slice); $('slicePos').disabled = S.slice === 'off' || S.slice === 'cloud';
    saveSettings(); renderLegend(); applyFlowSettings(rigs.A); sliceLabel();
  });
  function sliceLabel() {
    const r = rigs.A;
    if (S.slice === 'cloud') { $('slicePosOut').textContent = 'in 3D'; return; }
    if (S.slice === 'off' || !r.flow) { $('slicePosOut').textContent = S.slice === 'off' ? '' : `${S.slicePos}%`; return; }
    const m = r.flow.sliceInfo(), g = r.g, b = r.box3;
    let txt;
    if (S.slice === 'side') txt = Math.abs(m) < 0.03 ? 'centreline' : `${Math.abs(m).toFixed(2)} m to the ${m > 0 ? 'left' : 'right'}`;
    else if (S.slice === 'top') txt = `${m.toFixed(2)} m up`;
    else {
      const nose = g.x0 + b.x0 * g.s, tail = g.x0 + (b.x1 + 1) * g.s;
      txt = m < nose ? `${(nose - m).toFixed(1)} m ahead` : m > tail ? `${(m - tail).toFixed(1)} m behind the car` : `${(m - nose).toFixed(1)} m back from the nose`;
    }
    $('slicePosOut').textContent = txt;
  }
  $('slicePos').addEventListener('input', (e) => { S.slicePos = +e.target.value; applyFlowSettings(rigs.A); sliceLabel(); saveSettings(); });
  $('moving').addEventListener('change', (e) => { S.moving = e.target.checked; windChanged(); });

  $('viewSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]'); if (!b) return;
    S.view = b.dataset.view; setPressed($('viewSeg'), 'view', S.view); renderLegend(); saveSettings(); applyFlowSettings(rigs.A);
  });
  $('qualSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-q]'); if (!b || b.dataset.q === S.quality) return;
    S.quality = b.dataset.q; S.qualityManual = true; setPressed($('qualSeg'), 'q', S.quality); saveSettings();
    for (const r of active()) newSim(r);
    updateChips();
  });
  function syncGpuToggle() {
    const t = $('gpu');
    t.checked = useGPU();
    t.disabled = !gpuOK;
    $('gpuHint').textContent = !gpuOK ? 'Not available in this browser (needs WebGL2), so the CPU solver is used.'
      : gpuSoftware ? 'This browser draws WebGL in software (no graphics card found), so the CPU is usually faster.'
        : 'Runs the airflow on your graphics card: many times faster, finer grids.';
  }
  $('gpu').addEventListener('change', (e) => { S.gpu = e.target.checked; saveSettings(); for (const r of active()) newSim(r); updateChips(); });

  // ---------- low power ----------
  function applyLowPower() {
    $('lowPower').checked = !!S.lowPower;
    for (const r of Object.values(rigs)) {
      if (!r) continue;
      r.done = false;
      if (r.v3) r.v3.lowRes = !!S.lowPower;
      if (r.flow) { r.flow.lowPower = !!S.lowPower; }
      if (r.sim && !r.is3D) { sizeCanvases(r); clearTrails(r); }
    }
    // fewer smoke particles: the smoke has to be rebuilt
    const r = rigs.A;
    if (r && r.is3D && r.flow) {
      r.flow.destroy();
      r.flow = new Flow3D(r.v3, r.sim, r.g, r.box3, { particles: S.lowPower ? 12288 : 32768 });
      r.flow.lowPower = !!S.lowPower;
      applyFlowSettings(r); r.v3.attachFlow(r.flow);
    }
  }
  $('lowPower').addEventListener('change', (e) => { S.lowPower = e.target.checked; S.lowPowerSet = true; saveSettings(); applyLowPower(); });
  // phones and laptops on battery start in low power, unless the user has chosen
  if (!S.lowPowerSet) {
    S.lowPower = matchMedia('(pointer: coarse)').matches;
    if (navigator.getBattery) navigator.getBattery().then((b) => { if (!S.lowPowerSet && !b.charging && !S.lowPower) { S.lowPower = true; applyLowPower(); toast('On battery: Low power mode is on.'); } }).catch(() => {});
  }

  /**
   * Quick speed test for the 3D tunnel (~0.3 s): runs the 3D solver on a small empty grid and
   * picks the finest grid that settles in about half a minute on this computer. Only when the
   * user hasn't chosen a grid themselves. Returns cell updates per second.
   */
  let bench3d = null;
  function speedTest3D(gl) {
    if (bench3d !== null) return bench3d;
    let sim = null;
    try {
      const nx = 64, ny = 24, nz = 32;
      sim = new GpuLBM3D(gl, nx, ny, nz);
      sim.setCells(new Uint8Array(nx * ny * nz));
      sim.reset();
      sim.step(4); sim.finish();
      const t0 = performance.now();
      sim.step(24); sim.finish();
      const ms = Math.max(1, performance.now() - t0);
      bench3d = 24 * sim.N / (ms / 1000);
    } catch (err) { console.warn('speed test failed', err); bench3d = 0; }
    if (sim) sim.destroy();
    return bench3d;
  }
  function autoPick3D() {
    if (S.qualityManual || !rigs.A.v3) return;
    const rate = speedTest3D(rigs.A.v3.gl) * 0.45;   // drawing the air costs about as much again
    if (!rate) return;
    // work to settle ≈ 3.5 car lengths at lattice speed 0.1, on ≈ 2.7·c³ cells (c = cells per car length)
    const seconds = (c) => 35 * c * 2.7 * c ** 3 / rate;
    let pick = 'eco';
    for (const q of ['low', 'medium', 'high']) if (seconds(CELLS3[q]) <= 35) pick = q;
    const slow = seconds(CELLS3.eco) > 45;
    if (slow && !S.lowPowerSet && !S.lowPower) { S.lowPower = true; applyLowPower(); }
    if (pick !== S.quality) {
      S.quality = pick; setPressed($('qualSeg'), 'q', pick); saveSettings();
      toast(`Speed test: using the ${QUALITY_NAME[pick]} grid on this computer${slow ? ', with Low power mode' : ''}.`);
    }
  }
  $('particles').addEventListener('change', (e) => { S.particles = e.target.checked; for (const r of active()) clearTrails(r); saveSettings(); applyFlowSettings(rigs.A); if (rigs.A.flow && S.particles) rigs.A.flow.resetSmoke(); });
  $('streamlines').addEventListener('change', (e) => { S.streamlines = e.target.checked; for (const r of active()) { r.lines = null; if (S.streamlines) traceStreamlines(r); } saveSettings(); });

  $('toolSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tool]'); if (!b) return;
    tool = b.dataset.tool;
    for (const r of Object.values(rigs)) r.wrap.dataset.tool = tool;
    setPressed($('toolSeg'), 'tool', tool);
  });
  $('btnClearDraw').addEventListener('click', () => { for (const r of active()) { r.draw.fill(0); r.needsRebuild = true; } });

  function setRunning(v) {
    running = v;
    $('btnPlay').querySelector('span').textContent = v ? 'Pause' : 'Play';
    $('btnPlay').setAttribute('aria-label', v ? 'Pause' : 'Play');
    $('playIcon').setAttribute('d', v ? 'M4 3h3v10H4zM9 3h3v10H9z' : 'M4 2.5v11l9-5.5z');
  }
  $('btnPlay').addEventListener('click', () => setRunning(!running));
  function restartFlow() {
    for (const r of active()) {
      r.sim.reset(); resetAverages(r); r.banner.hidden = true;
      if (r.is3D) { if (r.flow) r.flow.resetSmoke(); } else { clearTrails(r); initParticles(r); }
    }
  }
  $('btnReset').addEventListener('click', restartFlow);
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select, button')) return;
    if (e.code === 'Space') { e.preventDefault(); setRunning(!running); }
    if (e.key === 'r' || e.key === 'R') restartFlow();
  });

  // ---------- read-outs ----------
  function updateHud() {
    const yaw = S.wind3d && S.yaw ? ` · crosswind ${yawText(S.yaw)}` : '';
    const wind = `${S.speed} km/h${S.angle ? ` · flow ${S.angle > 0 ? '+' : '−'}${Math.abs(S.angle)}°` : ''}${yaw} · road ${S.moving ? 'moving' : 'still'}`;
    for (const r of Object.values(rigs)) {
      r.nm.textContent = TEMPLATES[S.tpl].name;
      r.wind.textContent = S.wind3d ? `${wind} · full 3D airflow` : S.mode3d ? `${wind} · airflow shown on the simulated slice` : wind;
    }
    if (S.wind3d) sliceLabel();
  }

  function fmtK(n) { return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${Math.round(n)}`; }
  function updateChips() {
    const r = rigs.A;
    if (!r.sim) return;
    const len = r.bbox ? r.bbox.x1 - r.bbox.x0 + 1 : 1;
    const reSim = r.sim.speed * len / r.sim.nu;
    const reReal = (S.speed / 3.6) * len * (r.is3D ? r.g.s : r.pl.s) / NU_AIR;
    const grid = r.is3D ? `${r.sim.nx}×${r.sim.ny}×${r.sim.nz}</b> (${(r.sim.N / 1e6).toFixed(2)} M cells)` : `${r.sim.nx}×${r.sim.ny}</b>`;
    $('chips').innerHTML = `<span class="chip"><b>${r.is3D ? '3D GPU' : r.sim.isGPU ? 'GPU' : r.sim.isAsync ? 'CPU worker' : 'CPU'}</b> solver</span>` +
      `<span class="chip">Grid <b>${grid}</span>` +
      `<span class="chip"><b>${Math.round(stepsPerSec).toLocaleString('en')}</b> steps/s</span>` +
      `<span class="chip">Reynolds <b>${fmtK(reSim)}</b> sim · <b>${fmtK(reReal)}</b> real</span>`;
  }

  function renderLegend() {
    const L = {
      speed: ['Air speed', '0', `${Math.round(SPEED_RANGE * S.speed)} km/h`, Colormaps.css.speed],
      pressure: ['Pressure', 'suction', 'pushing', Colormaps.css.div],
      vorticity: [S.wind3d ? (S.slice === 'cloud' ? 'Swirl around the flow direction' : 'Swirl around the slice\'s axis') : 'Swirl (vorticity)', 'one way', 'the other way', Colormaps.css.div],
    }[S.view];
    const cloud = S.wind3d && S.slice === 'cloud';
    const hint = !cloud ? '' : { speed: 'Glows where the air is slower or faster than the wind; air at wind speed is clear.', pressure: 'Glows where the pressure is above or below the oncoming air.', vorticity: 'Shows the air spinning around the direction of travel, such as the vortices trailing off the car.' }[S.view];
    $('legend').innerHTML = `<span class="ttl">${L[0]}</span><span>${L[1]}</span><span class="bar" style="background:${L[3]}"></span><span>${L[2]}</span>` + (hint ? `<span class="lhint">${hint}</span>` : '');
  }

  const fmtN = (n) => minus(Math.abs(n) >= 1000 ? `${(n / 1000).toFixed(Math.abs(n) >= 10000 ? 1 : 2)} kN` : `${Math.round(n)} N`);
  const fmtKg = (n) => minus(`${Math.round(n / 9.81).toLocaleString('en')} kg`);

  function figDefs(a) {
    const tpl = TEMPLATES[S.tpl], lift = !!tpl.liftMode, d3 = rigs.A.is3D;
    const area = d3 && a.c.area ? `${a.c.area.toFixed(2)} m²` : '';
    const last = d3 && S.yaw
      ? { k: 'side', label: 'Side force', fmt: (v) => fmtN(Math.abs(v)), sub: a.ready ? `pushing the car to its ${a.side >= 0 ? 'left' : 'right'}` : '', cls: '', better: -1 }
      : { k: 'power', label: 'Power lost to drag', fmt: (v) => `${Math.round(v)} kW`, sub: a.ready ? `≈ ${Math.round(a.power * 1000 / 745.7)} hp` : '', cls: '', better: -1 };
    return [
      { k: 'cd', label: 'Drag coefficient', fmt: (v) => v.toFixed(2), sub: d3 ? `3D, per frontal area ${area}` : '2D, per frontal height', cls: 'drag', better: -1 },
      { k: 'cl', label: lift ? 'Lift coefficient' : 'Downforce coefficient', fmt: (v) => minus(v.toFixed(2)), sub: a.ready && a.cl < 0 && !lift ? 'negative: the body lifts' : d3 ? 'per frontal area' : lift ? 'per chord length' : 'per car length', cls: 'down', better: 1 },
      { k: 'eff', label: lift ? 'Lift ÷ drag' : 'Downforce ÷ drag', fmt: (v) => minus(v.toFixed(2)), sub: 'higher is more efficient', cls: '', better: 1 },
      { k: 'drag', label: 'Drag force', fmt: fmtN, sub: d3 ? `at ${S.speed} km/h` : `at ${S.speed} km/h, ${widthOf('A')} m wide`, cls: 'drag', better: -1 },
      { k: 'down', label: lift ? 'Lift' : 'Downforce', fmt: fmtKg, sub: a.ready && a.down < 0 ? (lift ? 'pushing down' : 'pulling up (lift)') : 'as weight on the tyres', cls: 'down', better: 1 },
      last,
    ];
  }

  function updateResults() {
    const tpl = TEMPLATES[S.tpl], lift = !!tpl.liftMode, dash = '—';
    const a = metrics(rigs.A), b = S.compare && rigs.B.sim ? metrics(rigs.B) : null;
    const FIGS = figDefs(a);
    $('figs').innerHTML = FIGS.map((f) => {
      const va = a.ready ? f.fmt(a[f.k]) : dash;
      let sub = `<small>${f.sub}</small>`;
      if (b) {
        const vb = b.ready ? f.fmt(b[f.k]) : dash;
        let delta = '';
        if (a.ready && b.ready && Math.abs(a[f.k]) > 1e-9) {
          const d = (b[f.k] - a[f.k]) / Math.abs(a[f.k]) * 100;
          const good = d * f.better > 0.5 ? 'up' : d * f.better < -0.5 ? 'down' : '';
          delta = ` <span class="delta ${good}">${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(1)}%</span>`;
        }
        sub = `<small class="cmp">B <b>${vb}</b>${delta}</small>`;
      }
      return `<div class="fig ${f.cls}"><span>${f.label}${b ? ' · A' : ''}</span><b>${va}</b>${sub}</div>`;
    }).join('');

    const n3 = $('note3d');
    n3.hidden = !rigs.A.is3D;
    if (rigs.A.is3D) {
      const cm = Math.round(rigs.A.g.s * 100);
      n3.textContent = `3D grid: ${cm} cm per cell. Thin parts (wings, the floor, the gap under the car) are only a cell or two thick at this size, so the 3D tunnel shows the overall flow, wake and crosswind well but under-predicts downforce. Use 2D for wing and floor studies, and Detailed for the finest 3D grid.`;
    }
    const r = rigs[editKey()], m = r === rigs.A ? a : b;
    $('partsTitle').textContent = S.compare ? `Where the forces come from · setup ${r.key}` : 'Where the forces come from';
    const c = m.c;
    const max = Math.max(1, ...c.parts.filter((p) => !p.leader).flatMap((p) => [Math.abs(p.drag), Math.abs(p.down)]));
    $('parts').innerHTML = c.parts.length ? c.parts.map((p) => {
      const dn = lift ? -p.down : p.down;
      if (p.leader) return `<div class="part leader"><span>${esc(partName(p.k))}</span><div class="bars"></div><span class="v">Shown for context, not counted in the totals · ${m.ready ? `${fmtN(p.drag)} drag` : 'measuring…'}</span></div>`;
      return `<div class="part"><span>${esc(partName(p.k))}</span><div class="bars">
        <div class="b d" style="width:${(Math.max(0, p.drag) / max * 100).toFixed(1)}%"></div>
        <div class="b f ${dn < 0 ? 'neg' : ''}" style="width:${(Math.abs(dn) / max * 100).toFixed(1)}%"></div></div>
        <span class="v">${m.ready ? `${fmtN(p.drag)} drag · ${fmtKg(dn)} ${lift ? 'lift' : 'downforce'}` : 'measuring…'}</span></div>`;
    }).join('') : '<div class="empty">Nothing in the tunnel. Pick a model or draw a shape.</div>';
  }

  function updateStatus() {
    for (const r of active()) {
      const st = r.status;
      if (r.sim.unstable) {
        st.dataset.s = 'bad'; st.textContent = 'Flow unstable';
        if (r.banner.hidden) { r.banner.textContent = 'The flow blew up, usually from a sharp or very thin drawing. Erase part of it, then press Restart flow.'; r.banner.hidden = false; }
        continue;
      }
      const need = settleSteps(r);
      if (r.done) { st.dataset.s = 'ok'; st.textContent = 'Done · paused to save power'; continue; }
      if (r.since < need) { st.dataset.s = 'wait'; st.textContent = `Settling ${Math.min(99, Math.round(r.since / need * 100))}%`; continue; }
      const last = r.history.slice(-40).map((h) => h[0]);
      if (!last.length) continue;
      const mean = last.reduce((x, y) => x + y, 0) / last.length;
      const spread = (Math.max(...last) - Math.min(...last)) / Math.max(1e-6, Math.abs(mean));
      if (spread < 0.03) { st.dataset.s = 'ok'; st.textContent = 'Converged'; } else { st.dataset.s = 'wave'; st.textContent = 'Unsteady wake · averaging'; }
      // Low power: once the numbers have settled (or averaged over a long unsteady wake),
      // stop simulating. Any change (resetAverages) starts it again.
      if (S.lowPower && ((spread < 0.03 && r.since > need * 1.6) || r.since > need * 2.5)) { r.done = true; st.dataset.s = 'ok'; st.textContent = 'Done · paused to save power'; }
    }
  }

  // ---------- chart ----------
  // Canvas can't read light-dark() custom properties, so resolve them through a probe element.
  const colorProbe = document.createElement('span');
  colorProbe.style.display = 'none';
  document.body.appendChild(colorProbe);
  function cssColor(v) { colorProbe.style.color = `var(${v})`; return getComputedStyle(colorProbe).color; }
  const chart = $('chart'), cctx = chart.getContext('2d');
  new ResizeObserver(() => drawChart()).observe(chart.parentElement);
  function drawChart() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.round(chart.clientWidth * dpr), H = Math.round(chart.clientHeight * dpr);
    if (!W || !H || !rigs.A || !rigs.A.sim) return;
    if (chart.width !== W || chart.height !== H) { chart.width = W; chart.height = H; }
    const ink = cssColor('--muted'), line = cssColor('--line'), colD = cssColor('--drag'), colF = cssColor('--down');
    $('chartKeyB').hidden = !S.compare;
    cctx.clearRect(0, 0, W, H);
    cctx.font = `${13 * dpr}px Barlow, system-ui, sans-serif`;
    cctx.fillStyle = ink;
    const series = active().filter((r) => r.history.length >= 2);
    if (!series.length) { cctx.fillText('Collecting data while the flow settles…', 8 * dpr, 22 * dpr); return; }
    let lo = 0, hi = 0, len = 2;
    for (const r of series) { len = Math.max(len, r.history.length); for (const [p, q] of r.history) { lo = Math.min(lo, p, q); hi = Math.max(hi, p, q); } }
    const pad = (hi - lo) * 0.1 || 0.5; lo -= pad; hi += pad;
    const left = 40 * dpr, top = 8 * dpr, bottom = H - 18 * dpr, right = W - 8 * dpr;
    const X = (i) => left + (right - left) * i / (len - 1);
    const Y = (v) => bottom - (bottom - top) * (v - lo) / (hi - lo);
    const span = hi - lo, stepV = [0.1, 0.2, 0.5, 1, 2, 5].find((st) => span / st <= 5) || 10;
    cctx.lineWidth = dpr;
    for (let v = Math.ceil(lo / stepV) * stepV; v <= hi; v += stepV) {
      const zero = Math.abs(v) < stepV / 2;
      cctx.strokeStyle = zero ? ink : line;
      cctx.beginPath(); cctx.moveTo(left, Y(v)); cctx.lineTo(right, Y(v)); cctx.stroke();
      cctx.fillText(zero ? '0' : minus(v.toFixed(stepV < 1 ? 1 : 0)), 4 * dpr, Y(v) + 4 * dpr);
    }
    cctx.fillText('time →', right - 44 * dpr, H - 3 * dpr);
    for (const r of series) {
      const off = len - r.history.length;
      cctx.setLineDash(r.key === 'B' ? [6 * dpr, 4 * dpr] : []);
      for (const [idx, col] of [[0, colD], [1, colF]]) {
        cctx.strokeStyle = col; cctx.lineWidth = 2 * dpr; cctx.beginPath();
        r.history.forEach((h, i) => { if (i) cctx.lineTo(X(i + off), Y(h[idx])); else cctx.moveTo(X(i + off), Y(h[idx])); });
        cctx.stroke();
      }
    }
    cctx.setLineDash([]);
  }

  // ---------- run log ----------
  const SHORT = { length: 'Length', rideHeight: 'RH', noseHeight: 'Nose', frontWing: 'FW', frontFlap: 'FF', rearWing: 'RW', rearFlap: 'RF', wingHeight: 'Wing ht', diffuser: 'Diff', splitter: 'Splitter', spoiler: 'Spoiler', slant: 'Slant', diameter: 'Ø', aoa: 'AoA' };
  function setupSummary(r) {
    const tpl = TEMPLATES[S.tpl], p = P(r.key);
    const bits = [];
    for (const c of tpl.controls) {
      if (c.key === 'wheels' || c.key === 'lengthAxis' || c.key === 'upAxis' || c.key === 'upsideDown') continue;
      if (c.key === 'slicePos') { if (p.profile === 'slice' && p.slicePos) bits.push(`slice ${p.slicePos}%`); continue; }
      if (c.key === 'flip') { if (p.flip) bits.push('flipped'); continue; }
      if (c.type === 'number') { if (p[c.key] > 0) bits.push(`published Cd ${p[c.key]}`); continue; }
      if (c.type === 'number') {
        return `<div class="ctl"><div class="row"><label for="c_${c.key}">${esc(c.label)}</label></div>
          <input class="num-in" type="number" id="c_${c.key}" data-k="${c.key}" min="${c.min}" max="${c.max}" step="${c.step}" value="${p[c.key] || ''}" placeholder="e.g. 0.27" inputmode="decimal">${hint}</div>`;
      }
      if (c.type === 'choice') { bits.push((c.options.find((o) => o[0] === p[c.key]) || [0, p[c.key]])[1]); continue; }
      if (c.type === 'toggle') {
        if (c.key === 'drs') bits.push(p.drs ? 'DRS open' : 'DRS shut');
        else if (c.key === 'carAhead') { if (p.carAhead) bits.push(`car ahead at ${p.gap} lengths`); }
        else if (c.key === 'beamWing') { if (p.beamWing) bits.push('beam wing'); }
        else if (!p[c.key]) bits.push(`no ${c.label.toLowerCase()}`);
        continue;
      }
      if ((c.key === 'rearWing' || c.key === 'wingHeight') && p.wing === false) continue;
      if (c.key === 'rearFlap' && p.drs) continue;
      if (c.key === 'gap') continue;
      bits.push(`${SHORT[c.key] || c.label} ${p[c.key]}${c.unit === '°' ? '°' : ' ' + c.unit}`);
    }
    if (r.draw.some((v) => v !== 0)) bits.push('+ drawing');
    return bits.join(' · ');
  }
  function saveRun() {
    const list = active().filter((r) => r.avg.w > 0);
    if (!list.length) { toast('Wait for the flow to settle first.'); return; }
    const tpl = TEMPLATES[S.tpl];
    for (const r of list) {
      const m = metrics(r);
      runs.push({
        n: (runs.at(-1)?.n || 0) + 1, model: tpl.name + (S.compare ? ` (${r.key})` : '') + (r.is3D ? ' · 3D' : ''), setup: setupSummary(r) + (r.is3D && S.yaw ? ` · crosswind ${yawText(S.yaw)}` : ''), speed: S.speed, angle: S.angle,
        cd: +m.cd.toFixed(3), cdown: +m.cl.toFixed(3), drag: Math.round(m.drag), downKg: Math.round(m.down / 9.81), eff: +m.eff.toFixed(2),
        lift: !!tpl.liftMode, grid: r.is3D ? `${r.sim.nx}×${r.sim.ny}×${r.sim.nz}` : `${r.sim.nx}×${r.sim.ny}`, settled: r.since >= settleSteps(r), refCd: P(r.key).refCd || null,
      });
    }
    store.set('runs', runs);
    renderRuns();
    toast(list.every((r) => r.since >= settleSteps(r)) ? (list.length > 1 ? 'A and B saved' : 'Run saved') : 'Saved (flow was still settling)');
  }
  function renderRuns() {
    if (!runs.length) { $('runs').innerHTML = '<div class="empty">No runs yet. When the status says Converged or Unsteady wake, press Save this run.</div>'; return; }
    const best = (key, better) => runs.reduce((bv, r) => (bv == null || (better ? r[key] > bv : r[key] < bv) ? r[key] : bv), null);
    const bCd = best('cd', false), bDown = best('cdown', true), bEff = best('eff', true);
    const multi = runs.length > 1;
    $('runs').innerHTML = '<table><thead><tr><th>#</th><th>Model</th><th>Setup</th><th class="n">Speed</th><th class="n">Cd</th><th class="n">Down/lift coeff.</th><th class="n">Drag</th><th class="n">Down/lift</th><th class="n">Efficiency</th><th></th></tr></thead><tbody>' +
      runs.map((r, i) => `<tr><td>${r.n}${r.settled ? '' : '*'}</td><td>${esc(r.model)}</td><td>${esc(r.setup)}</td><td class="n">${r.speed} km/h</td>
        <td class="n ${multi && r.cd === bCd ? 'best' : ''}">${r.cd.toFixed(2)}</td>
        <td class="n ${multi && r.cdown === bDown ? 'best' : ''}">${minus(r.cdown.toFixed(2))}${r.lift ? ' lift' : ''}</td>
        <td class="n">${fmtN(r.drag)}</td><td class="n">${minus(r.downKg.toLocaleString('en'))} kg</td>
        <td class="n ${multi && r.eff === bEff ? 'best' : ''}">${minus(r.eff.toFixed(2))}</td>
        <td><button class="x" data-del="${i}" aria-label="Delete run ${r.n}">✕</button></td></tr>`).join('') +
      '</tbody></table>' + (runs.some((r) => !r.settled) ? '<div class="note">* saved before the flow settled</div>' : '');
  }
  $('runs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-del]');
    if (!b) return;
    runs.splice(+b.dataset.del, 1); store.set('runs', runs); renderRuns();
  });
  $('btnSave').addEventListener('click', saveRun);
  $('btnClearRuns').addEventListener('click', () => { if (!runs.length) return; runs = []; store.set('runs', runs); renderRuns(); toast('Run log cleared'); });
  $('btnCsv').addEventListener('click', async () => {
    if (!runs.length) { toast('No runs to copy yet'); return; }
    const head = 'run,model,setup,speed_kmh,flow_angle_deg,cd,down_coeff,drag_N,down_kg,efficiency,grid,published_3d_cd';
    const rows = runs.map((r) => [r.n, r.model, r.setup, r.speed, r.angle, r.cd, r.cdown, r.drag, r.downKg, r.eff, r.grid, r.refCd ?? '']
      .map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','));
    try { await navigator.clipboard.writeText([head, ...rows].join('\n')); toast('CSV copied — paste it into a spreadsheet'); } catch { toast('Copy was blocked by the browser'); }
  });

  // ---------- share: setup codes in the page link ----------
  // Format (letters, digits and hyphens only, so it fits in a #link):
  //   <model>-<speed>-<angle>-<road 0/1>-a-<setup A values…>[-b-<setup B values…>][-w-<crosswind°>]
  // A trailing "w" means the 3D wind tunnel (never together with B: no Compare A/B in 3D).
  // Values follow the template's control order; toggles 0/1, choices by index,
  // fractional sliders ×100, negative numbers with an "n" prefix.
  const num = (v) => (v < 0 ? `n${-v}` : String(v));
  const unnum = (x) => { if (!/^n?\d+$/.test(x || '')) throw new Error('bad'); return x[0] === 'n' ? -Number(x.slice(1)) : Number(x); };
  function encodeSetup() {
    const tpl = TEMPLATES[S.tpl];
    const vals = (key) => tpl.controls.map((c) => {
      const v = P(key)[c.key];
      if (c.type === 'toggle') return v ? 1 : 0;
      if (c.type === 'choice') return Math.max(0, c.options.findIndex((o) => o[0] === v));
      return num(Math.round(c.step < 1 ? v * 100 : v));
    }).join('-');
    return [S.tpl, num(S.speed), num(S.angle), S.moving ? 1 : 0, 'a', vals('A')].concat(S.compare ? ['b', vals('B')] : [], S.wind3d ? ['w', num(S.yaw)] : []).join('-');
  }
  function decodeSetup(code) {
    try {
      const t = String(code).trim().replace(/^#/, '').split('-');
      const id = t[0];
      if (!Object.prototype.hasOwnProperty.call(TEMPLATES, id) || t[4] !== 'a') return null;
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
      if (t[i] === 'w') { wind = true; yaw = clamp(unnum(t[i + 1]), -20, 20); }
      return { tpl: id, speed: clamp(Math.round(unnum(t[1]) / 10) * 10, 60, 340), angle: clamp(unnum(t[2]), -10, 10), moving: t[3] === '1', A, B: wind ? null : B, wind, yaw };
    } catch { return null; }
  }
  let lastHash = '';
  function adoptSetup(d) {
    S.tpl = d.tpl; S.speed = d.speed; S.angle = d.angle; S.moving = d.moving;
    S.yaw = d.yaw || 0;
    if (d.wind) { S.wind3d = true; S.mode3d = true; } else if (S.wind3d) S.wind3d = false;
    params.A[d.tpl] = d.A;
    if (d.B) params.B[d.tpl] = d.B;
    S.compare = !!d.B; S.editing = 'A';
    saveSettings(); saveParams();
  }
  function applySetup(d) {
    adoptSetup(d);
    renderModels(); syncWindInputs(); renderLegend();
    newSim(rigs.A);
    setCompare(S.compare);
    setMode(S.wind3d ? 'wind' : S.mode3d ? '3d' : '2d');
    updateHud(); updateChips();
  }
  function setHash(code) {
    lastHash = code;
    try { history.replaceState(null, '', `#${code}`); } catch { location.hash = code; }
  }
  window.addEventListener('hashchange', () => {
    const h = location.hash.slice(1);
    if (!h || h === lastHash) return;
    const d = decodeSetup(h);
    if (d) { lastHash = h; applySetup(d); toast('Setup loaded from the link'); }
  });
  $('btnShare').addEventListener('click', async () => {
    const code = encodeSetup();
    setHash(code);
    $('codeIn').value = code;
    try { await navigator.clipboard.writeText(code); toast('Setup code copied'); }
    catch { $('codeIn').select(); toast('Copy the code from the box below'); }
  });
  $('btnLoad').addEventListener('click', () => {
    const d = decodeSetup($('codeIn').value);
    if (!d) { toast('That code doesn\'t look like an AeroLab setup'); return; }
    applySetup(d); setHash(encodeSetup()); toast('Setup loaded');
  });
  $('codeIn').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnLoad').click(); });

  // ---------- report & JSON ----------
  function buildReport() {
    const tpl = TEMPLATES[S.tpl], a = metrics(rigs.A), b = S.compare && rigs.B.sim ? metrics(rigs.B) : null;
    const sim = rigs.A.sim, d3 = rigs.A.is3D, solver = d3 ? '3D GPU' : sim.isGPU ? 'GPU' : sim.isAsync ? 'CPU worker' : 'CPU';
    const L = [`# AeroLab report: ${tpl.name}${d3 ? ' (3D)' : ''}`, '',
      `${new Date().toISOString().slice(0, 10)} · AeroLab v0.7.5 · ${solver} solver, grid ${d3 ? `${sim.nx}×${sim.ny}×${sim.nz}` : `${sim.nx}×${sim.ny}`} · ${rigs.A.status.textContent}`, '',
      `**Wind:** ${S.speed} km/h, flow angle ${S.angle}°${d3 ? `, crosswind ${yawText(S.yaw)}` : ''}, road ${S.moving ? 'moving' : 'still'}`,
      `**Setup${b ? ' A' : ''}:** ${setupSummary(rigs.A) || 'default'}`];
    if (b) L.push(`**Setup B:** ${setupSummary(rigs.B) || 'default'}`);
    L.push('', d3 ? '## Results (3D simulation)' : '## Results (2D estimates)', '');
    const defs = figDefs(a);
    if (b) {
      L.push('| Measure | A | B | Change |', '| --- | ---: | ---: | ---: |');
      for (const f of defs) {
        const d = a.ready && b.ready && Math.abs(a[f.k]) > 1e-9 ? (b[f.k] - a[f.k]) / Math.abs(a[f.k]) * 100 : null;
        const ch = d == null ? '' : `${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(1)}%`;
        L.push(`| ${f.label} | ${a.ready ? f.fmt(a[f.k]) : '—'} | ${b.ready ? f.fmt(b[f.k]) : '—'} | ${ch} |`);
      }
    } else {
      L.push('| Measure | Value |', '| --- | ---: |');
      for (const f of defs) L.push(`| ${f.label} | ${a.ready ? f.fmt(a[f.k]) : '—'} |`);
    }
    if (P('A').refCd > 0) L.push('', d3 ? `Published drag coefficient: ${P('A').refCd}.` : `Published 3D drag coefficient: ${P('A').refCd} (AeroLab's 2D value is per frontal height of a side slice, so compare rankings across cars rather than the numbers).`);
    L.push('', `## Forces by part${b ? ' (setup A)' : ''}`, '', '| Part | Drag | Downforce |', '| --- | ---: | ---: |');
    for (const p of a.c.parts) if (!p.leader) L.push(`| ${partName(p.k)} | ${fmtN(p.drag)} | ${fmtKg(tpl.liftMode ? -p.down : p.down)} |`);
    L.push('', d3 ? '_A coarse 3D grid (a few cm per cell): trust the trends; absolute drag reads high at low resolution._' : '_A 2D side slice: trust the trends, not the absolute numbers. Forces assume the car\'s real width._', '', `Setup code: \`${encodeSetup()}\``);
    return L.join('\n');
  }
  $('btnReport').addEventListener('click', async () => {
    if (!(rigs.A.avg.w > 0)) { toast('Wait for the flow to settle first.'); return; }
    try { await navigator.clipboard.writeText(buildReport()); toast('Report copied as Markdown'); } catch { toast('Copy was blocked by the browser'); }
  });
  $('btnJson').addEventListener('click', async () => {
    if (!runs.length) { toast('No runs to copy yet'); return; }
    try { await navigator.clipboard.writeText(JSON.stringify({ app: 'AeroLab', version: '0.6', runs }, null, 1)); toast('Run log copied as JSON'); } catch { toast('Copy was blocked by the browser'); }
  });
  $('jsonIn').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const list = Array.isArray(data) ? data : data.runs;
      if (!Array.isArray(list)) throw new Error('no runs');
      const str = (v, max = 200) => String(v ?? '').slice(0, max);
      const nr = (v) => (Number.isFinite(+v) ? +v : 0);
      let n = runs.at(-1)?.n || 0, added = 0;
      for (const r of list.slice(0, 500)) {
        if (!r || typeof r !== 'object') continue;
        runs.push({ n: ++n, model: str(r.model, 60), setup: str(r.setup), speed: nr(r.speed), angle: nr(r.angle), cd: nr(r.cd), cdown: nr(r.cdown),
          drag: nr(r.drag), downKg: nr(r.downKg), eff: nr(r.eff), lift: !!r.lift, grid: str(r.grid, 20), settled: r.settled !== false, refCd: r.refCd == null ? null : nr(r.refCd) });
        added++;
      }
      store.set('runs', runs); renderRuns();
      toast(added ? `Imported ${added} run${added > 1 ? 's' : ''}` : 'No runs found in that file');
    } catch { toast('That file isn\'t an AeroLab run log'); }
  });

  // ---------- import 3D models (phase 4) ----------
  function useMesh(mesh) {
    Mesh.prepare(mesh);
    TEMPLATES.custom = Mesh.makeTemplate(mesh);
    params.A.custom = { ...TEMPLATES.custom.defaults };
    params.B.custom = { ...TEMPLATES.custom.defaults };
    S.tpl = 'custom'; saveSettings(); saveParams();
    for (const r of active()) newSim(r);
    renderModels(); renderSetup(); updateHud(); updateChips();
    const i = mesh.info;
    toast(`${mesh.name}: ${i.count.toLocaleString('en')} triangles, ${i.lengthM.toFixed(2)} m long`);
  }
  $('meshIn').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 300 * 1024 * 1024) { toast('That file is over 300 MB; try a lighter export.'); return; }
    toast(`Reading ${file.name}…`);
    await new Promise((res) => setTimeout(res, 30));
    try { useMesh(Mesh.parseFile(file.name, await file.arrayBuffer())); }
    catch (err) { toast(err && err.message ? err.message : 'Could not read that model.'); }
  });
  if (window.PhotoUI) PhotoUI.init({ useMesh, toast });
  $('btnSample').addEventListener('click', () => {
    const outline = TEMPLATES.road.build({ ...TEMPLATES.road.defaults, wheels: false }).find((pr) => pr.kind === 'poly').pts;
    useMesh(Mesh.sampleCar(outline));
  });

  let toastTimer;
  function toast(msg) {
    let t = document.querySelector('.toast');
    if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
  }

  // ---------- boot ----------
  { const d = decodeSetup(location.hash.slice(1)); if (d) { lastHash = location.hash.slice(1); adoptSetup(d); } }
  rigs.A = makeRig('A');
  rigs.B = makeRig('B');
  rigs.B.wrap.hidden = true;
  renderModels();
  syncWindInputs();
  setPressed($('viewSeg'), 'view', S.view);
  setPressed($('qualSeg'), 'q', S.quality);
  syncGpuToggle();
  $('particles').checked = S.particles;
  $('streamlines').checked = S.streamlines;
  setPressed($('sliceSeg'), 'slice', S.slice);
  $('slicePos').value = S.slicePos; $('slicePos').disabled = S.slice === 'off' || S.slice === 'cloud';
  renderLegend();
  applyLowPower();
  newSim(rigs.A);
  setCompare(S.compare);
  setMode(S.wind3d ? 'wind' : S.mode3d ? '3d' : '2d');
  updateHud();
  updateChips();
  renderRuns();
  requestAnimationFrame(frame);
}
