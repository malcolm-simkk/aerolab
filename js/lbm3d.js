/*
 * AeroLab — 3D lattice Boltzmann solver, CPU reference (D3Q19).
 *
 * Same physics as the 2D solver, one dimension up: regularised BGK collision,
 * Smagorinsky LES, fused pull-stream/collide. This version is the reference the GPU
 * solver (lbm3d-gpu.js) is checked against, and what the Node tests run. It is far too
 * slow for live use at full size; the app uses the GPU.
 *
 * Grid: index = x + nx * (y + ny * z). x → flow, y ↑ (layer 0 is the road), z across.
 * Boundaries: inlet (x = 0), top and both sides = free stream; outlet = fixed pressure
 * after an absorbing sponge; road = moving wall; car = half-way bounce-back.
 * Wind can come at an angle: pitch (from below/above) and yaw (crosswind).
 */
(function (root) {
  'use strict';

  const CX = [0, 1, -1, 0, 0, 0, 0, 1, -1, 1, -1, 1, -1, 1, -1, 0, 0, 0, 0];
  const CY = [0, 0, 0, 1, -1, 0, 0, 1, -1, -1, 1, 0, 0, 0, 0, 1, -1, 1, -1];
  const CZ = [0, 0, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, -1, -1, 1, 1, -1, -1, 1];
  const W = [1 / 3, 1 / 18, 1 / 18, 1 / 18, 1 / 18, 1 / 18, 1 / 18,
    1 / 36, 1 / 36, 1 / 36, 1 / 36, 1 / 36, 1 / 36, 1 / 36, 1 / 36, 1 / 36, 1 / 36, 1 / 36, 1 / 36];
  const OPP = [0, 2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13, 16, 15, 18, 17];
  const Q = 19, MAX_PARTS = 8;

  function feq(i, rho, ux, uy, uz) {
    const cu = 3 * (CX[i] * ux + CY[i] * uy + CZ[i] * uz);
    return W[i] * rho * (1 + cu + 0.5 * cu * cu - 1.5 * (ux * ux + uy * uy + uz * uz));
  }

  class LBM3D {
    constructor(nx, ny, nz, opts = {}) {
      this.nx = nx; this.ny = ny; this.nz = nz; this.N = nx * ny * nz;
      this.f = new Float32Array(Q * this.N);
      this.g = new Float32Array(Q * this.N);
      this.rho = new Float32Array(this.N).fill(1);
      this.ux = new Float32Array(this.N); this.uy = new Float32Array(this.N); this.uz = new Float32Array(this.N);
      this.cell = new Uint8Array(this.N);
      this.nu = opts.nu ?? LBM3D.DEFAULT_NU;
      this.cs = opts.cs ?? 0.16;
      this.sponge = Math.max(6, Math.round(nx * 0.08));
      this.movingGround = true;
      this.sumF = new Float64Array(MAX_PARTS * 3);
      this.sumSteps = 0; this.steps = 0; this.unstable = false; this.clamped = 0;
      this._fi = new Float64Array(Q); this._fe = new Float64Array(Q); this._feqIn = new Float64Array(Q); this._feqWall = new Float64Array(Q);
      for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) this.cell[i + nx * ny * k] = 1;
      this.setInlet(0.08, 0, 0);
      this.reset();
    }

    /** speed (lattice units), yaw = crosswind angle (+ = air moving towards +z), pitch = air rising. */
    setInlet(speed, yawRad = 0, pitchRad = 0) {
      this.speed = speed;
      this.uin = speed * Math.cos(pitchRad) * Math.cos(yawRad);
      this.vin = speed * Math.sin(pitchRad);
      this.win = speed * Math.cos(pitchRad) * Math.sin(yawRad);
      for (let i = 0; i < Q; i++) this._feqIn[i] = feq(i, 1, this.uin, this.vin, this.win);
    }

    reset() {
      const { N, cell, f } = this;
      for (let c = 0; c < N; c++) {
        const fl = cell[c] === 0;
        const u = fl ? this.uin : 0, v = fl ? this.vin : 0, w = fl ? this.win : 0;
        for (let i = 0; i < Q; i++) f[i * N + c] = feq(i, 1, u, v, w);
        this.rho[c] = 1; this.ux[c] = u; this.uy[c] = v; this.uz[c] = w;
      }
      this.steps = 0; this.unstable = false; this.clamped = 0;
      this.readForces();
    }

    setCells(cells) {
      const { N, nx, ny, f } = this;
      for (let c = 0; c < N; c++) {
        let v = cells[c];
        if (((c / nx) | 0) % ny === 0) v = 1;
        if (this.cell[c] !== 0 && v === 0) for (let i = 0; i < Q; i++) f[i * N + c] = feq(i, 1, 0, 0, 0);
        if (v !== 0) { this.ux[c] = 0; this.uy[c] = 0; this.uz[c] = 0; this.rho[c] = 1; }
        this.cell[c] = v;
      }
    }

    /** Average force per part (lattice units) since the last call: {fx, fy, fz, steps}. */
    readForces() {
      const n = Math.max(1, this.sumSteps);
      const out = { fx: new Float64Array(MAX_PARTS), fy: new Float64Array(MAX_PARTS), fz: new Float64Array(MAX_PARTS), steps: this.sumSteps };
      for (let p = 0; p < MAX_PARTS; p++) { out.fx[p] = this.sumF[p * 3] / n; out.fy[p] = this.sumF[p * 3 + 1] / n; out.fz[p] = this.sumF[p * 3 + 2] / n; }
      this.sumF.fill(0); this.sumSteps = 0;
      return out;
    }

    step(count = 1) { for (let k = 0; k < count && !this.unstable; k++) this._step(); }

    _step() {
      const { nx, ny, nz, N, f, g, cell, sumF } = this;
      const fi = this._fi, fe = this._fe, feqIn = this._feqIn;
      const tau0 = 3 * this.nu + 0.5, les = 18 * Math.SQRT2 * this.cs * this.cs;
      const uw = this.movingGround ? this.speed : 0;
      // Moving road: air leaving the road takes the road's own velocity (equilibrium wall).
      // Half-way bounce-back with a moving-wall term grew a one-cell odd-even ripple along
      // the road at low viscosity; the belt moves at free-stream speed, so this is well posed.
      const feqWall = this._feqWall;
      for (let i = 0; i < Q; i++) feqWall[i] = feq(i, 1, uw, 0, 0);
      const spongeStart = nx - this.sponge;
      const sy = nx, sz = nx * ny;
      const off = CX.map((cx, i) => cx + sy * CY[i] + sz * CZ[i]);
      let bad = false;
      for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
        const c = x + sy * y + sz * z;
        if (cell[c] !== 0) continue;
        const interior = x > 0 && x < nx - 1 && y > 0 && y < ny - 1 && z > 0 && z < nz - 1;
        let rho = 0, mx = 0, my = 0, mz = 0;
        for (let i = 0; i < Q; i++) {
          let v;
          const xs = x - CX[i], ys = y - CY[i], zs = z - CZ[i];
          if (!interior && (xs < 0 || xs >= nx || ys < 0 || ys >= ny || zs < 0 || zs >= nz)) {
            if (xs < 0) v = feqIn[i];
            else if (xs >= nx) v = feq(i, 1, this.ux[c], this.uy[c], this.uz[c]);
            else if (ys < 0) v = uw ? feqWall[i] : f[OPP[i] * N + c];
            else v = feqIn[i]; // top and sides
          } else {
            const s = c - off[i], cs = cell[s];
            if (cs === 0) v = f[i * N + s];
            else {
              const fo = f[OPP[i] * N + c];
              if (cs === 1) v = uw ? feqWall[i] : fo;
              else {
                v = fo;
                // gauge pressure: subtracting the at-rest population W[i] changes nothing for a
                // whole closed car, but keeps parts that touch (wing pylons on the body) from
                // picking up the full ambient pressure on their hidden contact faces
                const gp = fo - W[i];
                sumF[cs * 3] -= 2 * CX[i] * gp; sumF[cs * 3 + 1] -= 2 * CY[i] * gp; sumF[cs * 3 + 2] -= 2 * CZ[i] * gp;
              }
            }
          }
          fi[i] = v; rho += v; mx += CX[i] * v; my += CY[i] * v; mz += CZ[i] * v;
        }
        let ux = mx / rho, uy = my / rho, uz = mz / rho;
        if (!(rho > 0.5 && rho < 2) || ux * ux + uy * uy + uz * uz > 0.16) {
          if (!Number.isFinite(rho)) { bad = true; continue; }
          this.clamped++;
          rho = Math.min(2, Math.max(0.5, rho));
          const l = Math.hypot(ux, uy, uz), sc = l > 0.2 ? 0.2 / l : 1;
          ux *= sc; uy *= sc; uz *= sc;
          for (let i = 0; i < Q; i++) fi[i] = feq(i, rho, ux, uy, uz);
        }
        let t0 = tau0;
        if (x > spongeStart) {
          const r = (x - spongeStart) / this.sponge;
          t0 += 1.5 * r;
          ux += 0.08 * r * (this.uin - ux); uy += 0.08 * r * (this.vin - uy); uz += 0.08 * r * (this.win - uz);
        }
        let pxx = 0, pyy = 0, pzz = 0, pxy = 0, pxz = 0, pyz = 0;
        for (let i = 0; i < Q; i++) {
          const e = feq(i, rho, ux, uy, uz);
          fe[i] = e;
          const ne = fi[i] - e, cx = CX[i], cy = CY[i], cz = CZ[i];
          pxx += cx * cx * ne; pyy += cy * cy * ne; pzz += cz * cz * ne;
          pxy += cx * cy * ne; pxz += cx * cz * ne; pyz += cy * cz * ne;
        }
        const qn = Math.sqrt(pxx * pxx + pyy * pyy + pzz * pzz + 2 * (pxy * pxy + pxz * pxz + pyz * pyz));
        const tau = 0.5 * (t0 + Math.sqrt(t0 * t0 + les * qn / rho));
        const k = (1 - 1 / tau) * 4.5;
        for (let i = 0; i < Q; i++) {
          const cx = CX[i], cy = CY[i], cz = CZ[i];
          const neq = W[i] * ((cx * cx - 1 / 3) * pxx + (cy * cy - 1 / 3) * pyy + (cz * cz - 1 / 3) * pzz + 2 * (cx * cy * pxy + cx * cz * pxz + cy * cz * pyz));
          g[i * N + c] = fe[i] + k * neq;
        }
        this.rho[c] = rho; this.ux[c] = ux; this.uy[c] = uy; this.uz[c] = uz;
      }
      this.f = g; this.g = f;
      this.steps++; this.sumSteps++;
      if (bad) this.unstable = true;
    }
  }

  // Lattice viscosity. 0.003 (tau 0.509) stays stable with the regularised collision + LES and
  // gives ~3× the Reynolds number of 0.01; at 0.01 the boundary layers were a quarter of the
  // car long and drag read 3–5× too high (tests/sim3d.test.js, AGENTS.md log v0.6).
  LBM3D.DEFAULT_NU = 0.003;
  LBM3D.MAX_PARTS = MAX_PARTS;
  LBM3D.Q = Q;
  LBM3D.lattice = { CX, CY, CZ, W, OPP };

  if (typeof module !== 'undefined' && module.exports) module.exports = LBM3D;
  else root.LBM3D = LBM3D;
})(typeof window !== 'undefined' ? window : globalThis);
