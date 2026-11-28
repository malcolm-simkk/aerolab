/*
 * AeroLab — CPU solver running in a Web Worker.
 *
 * WorkerLBM has the same interface as LBM / GpuLBM, but the physics runs on a
 * background thread so the page stays smooth. The worker is built from a Blob that
 * contains lbm.js's factory (LBM.factorySource), so it works from file://, from a web
 * server and inside the published artifact, with no extra file to load.
 *
 * It is asynchronous: the app calls pump() once per frame. pump() asks for the next
 * batch of steps if the worker is idle and returns how many steps finished since the
 * last call. rho/ux/uy are replaced with the worker's latest copy when a batch lands.
 */
(function (root) {
  'use strict';

  // Runs inside the worker. `LBM` is the class built from lbm.js's factory.
  function workerMain(LBM) {
    let sim = null;
    self.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'init') sim = new LBM(m.nx, m.ny);
      else if (m.type === 'cells') sim.setCells(m.cells);
      else if (m.type === 'inlet') sim.setInlet(m.speed, m.angle);
      else if (m.type === 'moving') sim.movingGround = m.value;
      else if (m.type === 'reset') sim.reset();
      else if (m.type === 'step') {
        const t0 = performance.now();
        let n = 0;
        while (n < m.max && !sim.unstable && (n < 1 || m.exact || performance.now() - t0 < m.ms)) { sim.step(1); n++; }
        const F = sim.readForces();
        const rho = sim.rho.slice(), ux = sim.ux.slice(), uy = sim.uy.slice();
        self.postMessage({
          type: 'state', epoch: m.epoch, n, steps: sim.steps, unstable: sim.unstable, clamped: sim.clamped,
          rho, ux, uy, fx: F.fx, fy: F.fy, ms: performance.now() - t0,
        }, [rho.buffer, ux.buffer, uy.buffer, F.fx.buffer, F.fy.buffer]);
      }
    };
  }

  class WorkerLBM {
    static isSupported() {
      try { return typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && !!(root.LBM && root.LBM.factorySource); } catch { return false; }
    }

    constructor(nx, ny) {
      const LBM = root.LBM;
      this.nx = nx; this.ny = ny; this.N = nx * ny;
      this.nu = LBM.DEFAULT_NU; this.cs = LBM.DEFAULT_CS;
      this.isAsync = true;
      this.cell = new Uint8Array(this.N);
      for (let x = 0; x < nx; x++) this.cell[(ny - 1) * nx + x] = 1;
      this.rho = new Float32Array(this.N).fill(1);
      this.ux = new Float32Array(this.N);
      this.uy = new Float32Array(this.N);
      this.steps = 0; this.unstable = false; this.clamped = 0;
      this._epoch = 0; this._busy = false; this._newSteps = 0;
      this._accFx = new Float64Array(LBM.MAX_PARTS); this._accFy = new Float64Array(LBM.MAX_PARTS); this._accN = 0;
      this._waiters = [];
      const src = `(${workerMain.toString()})((${LBM.factorySource})());`;
      this._url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      this.w = new Worker(this._url);
      this.w.onmessage = (e) => this._onState(e.data);
      this.w.onerror = (e) => { console.error('Solver worker error', e.message); this.unstable = true; };
      this.w.postMessage({ type: 'init', nx, ny });
      this._moving = true;
      this.setInlet(0.08, 0);
    }

    get movingGround() { return this._moving; }
    set movingGround(v) { this._moving = !!v; this.w.postMessage({ type: 'moving', value: this._moving }); }

    setInlet(speed, angleRad) {
      this.speed = speed;
      this.uin = speed * Math.cos(angleRad);
      this.vin = -speed * Math.sin(angleRad);
      this.w.postMessage({ type: 'inlet', speed, angle: angleRad });
    }

    reset() {
      this.w.postMessage({ type: 'reset' });
      for (let i = 0; i < this.N; i++) {
        const fluid = this.cell[i] === 0;
        this.rho[i] = 1; this.ux[i] = fluid ? this.uin : 0; this.uy[i] = fluid ? this.vin : 0;
      }
      this.steps = 0; this.unstable = false; this.clamped = 0;
      this._drop();
    }

    setCells(cells) {
      const { N, nx, ny } = this;
      for (let i = 0; i < N; i++) {
        this.cell[i] = i >= (ny - 1) * nx ? 1 : cells[i];
        if (this.cell[i] !== 0) { this.ux[i] = 0; this.uy[i] = 0; this.rho[i] = 1; }
      }
      this.w.postMessage({ type: 'cells', cells: this.cell.slice() });
      this._drop();
    }

    /** Forget forces from batches that started before a geometry change or reset. */
    _drop() { this._epoch++; this._accFx.fill(0); this._accFy.fill(0); this._accN = 0; this._newSteps = 0; }

    /** Call once per frame. Returns the number of steps completed since the last call. */
    pump(maxSteps = 400, ms = 24) {
      if (!this._busy && !this.unstable) {
        this._busy = true;
        this.w.postMessage({ type: 'step', max: maxSteps, ms, epoch: this._epoch });
      }
      const n = this._newSteps;
      this._newSteps = 0;
      return n;
    }

    /** Run exactly n steps (for tests). Resolves when they are done. */
    stepExact(n) {
      return new Promise((resolve) => {
        this._waiters.push(resolve);
        this._busy = true;
        this.w.postMessage({ type: 'step', max: n, exact: true, epoch: this._epoch });
      });
    }

    step() { /* asynchronous solver: the app uses pump() instead */ }

    _onState(d) {
      this._busy = false;
      if (d.epoch === this._epoch) {
        this.rho = d.rho; this.ux = d.ux; this.uy = d.uy;
        this.steps = d.steps; this.unstable = d.unstable; this.clamped = d.clamped;
        for (let k = 0; k < d.fx.length; k++) { this._accFx[k] += d.fx[k] * d.n; this._accFy[k] += d.fy[k] * d.n; }
        this._accN += d.n;
        this._newSteps += d.n;
      }
      const w = this._waiters.shift();
      if (w) w(d);
    }

    readForces() {
      const n = this._accN || 1;
      const out = { fx: this._accFx.map((v) => v / n), fy: this._accFy.map((v) => v / n), steps: this._accN };
      this._accFx.fill(0); this._accFy.fill(0); this._accN = 0;
      return out;
    }

    sampleVelocity(px, py) {
      const { nx, ny, ux, uy } = this;
      const x = px - 0.5, y = py - 0.5;
      const x0 = Math.floor(x), y0 = Math.floor(y);
      if (x0 < 0 || y0 < 0 || x0 >= nx - 1 || y0 >= ny - 1) return null;
      const tx = x - x0, ty = y - y0;
      const i00 = y0 * nx + x0, i10 = i00 + 1, i01 = i00 + nx, i11 = i01 + 1;
      const a = (1 - tx) * (1 - ty), b = tx * (1 - ty), c = (1 - tx) * ty, d = tx * ty;
      return [ux[i00] * a + ux[i10] * b + ux[i01] * c + ux[i11] * d, uy[i00] * a + uy[i10] * b + uy[i01] * c + uy[i11] * d];
    }

    destroy() { this.w.terminate(); URL.revokeObjectURL(this._url); }
  }

  root.WorkerLBM = WorkerLBM;
})(typeof window !== 'undefined' ? window : globalThis);
