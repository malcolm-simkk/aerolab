/*
 * AeroLab — D2Q9 lattice Boltzmann solver
 * Regularised BGK collision + Smagorinsky LES turbulence model, fused pull-stream/collide.
 *
 * Grid convention: x → right (flow direction), y → DOWN. Row ny-1 is the road.
 * Cell codes: 0 = fluid, 1 = ground (road, optionally moving), >= 2 = body parts
 * (part ids come from geometry.js). Forces on body parts are measured with the
 * momentum-exchange method and summed per part, so the UI can show how much
 * drag / downforce each part makes.
 *
 * Works in the browser (window.LBM) and in Node (module.exports) for tests.
 */
(function (root) {
  'use strict';

  // Everything lives in this factory so the same code can be copied into a Web Worker
  // (see lbm-worker.js): LBM.factorySource is its source text.
  function lbmFactory() {
    const CX = [0, 1, 0, -1, 0, 1, -1, -1, 1];
    const CY = [0, 0, 1, 0, -1, 1, 1, -1, -1];
    const W = [4 / 9, 1 / 9, 1 / 9, 1 / 9, 1 / 9, 1 / 36, 1 / 36, 1 / 36, 1 / 36];
    const OPP = [0, 3, 4, 1, 2, 7, 8, 5, 6];
    const FLUID = 0;
    const GROUND = 1;
    const MAX_PARTS = 8;

    function feq(i, rho, ux, uy) {
      const cu = 3 * (CX[i] * ux + CY[i] * uy);
      return W[i] * rho * (1 + cu + 0.5 * cu * cu - 1.5 * (ux * ux + uy * uy));
    }

    class LBM {
      /**
       * @param {number} nx grid width (cells)
       * @param {number} ny grid height (cells)
       * @param {{nu?:number, cs?:number}} [opts] nu = lattice viscosity, cs = Smagorinsky constant
       */
      constructor(nx, ny, opts = {}) {
        this.nx = nx;
        this.ny = ny;
        this.N = nx * ny;
        this.f = new Float32Array(9 * this.N);
        this.g = new Float32Array(9 * this.N);
        this.rho = new Float32Array(this.N);
        this.ux = new Float32Array(this.N);
        this.uy = new Float32Array(this.N);
        this.cell = new Uint8Array(this.N);
        this.nu = opts.nu ?? 0.015;
        this.cs = opts.cs ?? 0.16;
        this.sponge = Math.max(8, Math.round(nx * 0.07)); // damping zone before the outlet
        this.movingGround = true;
        // Per-part force sums since the last readForces() call (lattice units, y down).
        this.sumFx = new Float64Array(MAX_PARTS);
        this.sumFy = new Float64Array(MAX_PARTS);
        this.sumSteps = 0;
        this.steps = 0;
        this.unstable = false;
        this.clamped = 0; // cells the safety valve had to calm down
        this._fi = new Float64Array(9);
        this._fe = new Float64Array(9);
        this._feqIn = new Float64Array(9);
        for (let x = 0; x < nx; x++) this.cell[(ny - 1) * nx + x] = GROUND;
        this.setInlet(0.08, 0);
        this.reset();
      }

      /** Free-stream speed (lattice units, keep <= 0.13) and flow pitch angle (radians, + = air rising). */
      setInlet(speed, angleRad) {
        this.speed = speed;
        this.uin = speed * Math.cos(angleRad);
        this.vin = -speed * Math.sin(angleRad);
        for (let i = 0; i < 9; i++) this._feqIn[i] = feq(i, 1, this.uin, this.vin);
      }

      /** Re-initialise the whole field to uniform free-stream flow. */
      reset() {
        const { N, cell } = this;
        for (let idx = 0; idx < N; idx++) {
          const fluid = cell[idx] === FLUID;
          this._setEq(idx, 1, fluid ? this.uin : 0, fluid ? this.vin : 0);
        }
        this.steps = 0;
        this.unstable = false;
        this.clamped = 0;
        this.readForces();
      }

      _setEq(idx, rho, ux, uy) {
        const N = this.N;
        for (let i = 0; i < 9; i++) this.f[i * N + idx] = feq(i, rho, ux, uy);
        this.rho[idx] = rho;
        this.ux[idx] = ux;
        this.uy[idx] = uy;
      }

      /**
       * Swap in a new obstacle map without restarting the flow. Cells that open up
       * become still air; the bottom row always stays ground.
       */
      setCells(cells) {
        const { N, nx, ny } = this;
        for (let idx = 0; idx < N; idx++) {
          let c = cells[idx];
          if (idx >= (ny - 1) * nx) c = GROUND;
          if (this.cell[idx] !== FLUID && c === FLUID) this._setEq(idx, 1, 0, 0);
          if (c !== FLUID) { this.ux[idx] = 0; this.uy[idx] = 0; this.rho[idx] = 1; }
          this.cell[idx] = c;
        }
      }

      /** Returns the average force per part since the last call and clears the sums. */
      readForces() {
        const n = Math.max(1, this.sumSteps);
        const out = { fx: new Float64Array(MAX_PARTS), fy: new Float64Array(MAX_PARTS), steps: this.sumSteps };
        for (let p = 0; p < MAX_PARTS; p++) {
          out.fx[p] = this.sumFx[p] / n;
          out.fy[p] = this.sumFy[p] / n;
        }
        this.sumFx.fill(0);
        this.sumFy.fill(0);
        this.sumSteps = 0;
        return out;
      }

      step(count = 1) {
        for (let k = 0; k < count && !this.unstable; k++) this._step();
      }

      _step() {
        const { nx, ny, N, f, g, cell, sumFx, sumFy } = this;
        const fi = this._fi;
        const fe = this._fe;
        const feqIn = this._feqIn;
        const tau0 = 3 * this.nu + 0.5;
        const les = 18 * Math.SQRT2 * this.cs * this.cs;
        const uw = this.movingGround ? this.speed : 0;
        const spongeStart = nx - this.sponge;
        const rhoA = this.rho, uxA = this.ux, uyA = this.uy;
        let bad = false;

        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const idx = y * nx + x;
            if (cell[idx] !== FLUID) continue;

            // --- pull streaming with boundary handling ---
            let rho = 0, mx = 0, my = 0;
            for (let i = 0; i < 9; i++) {
              const xs = x - CX[i];
              const ys = y - CY[i];
              let v;
              if (xs < 0 || ys < 0) {
                v = feqIn[i]; // inlet (left) and top: free stream
              } else if (xs >= nx) {
                // outlet: fixed pressure, local velocity (lets wake vortices leave cleanly)
                v = feq(i, 1, uxA[idx], uyA[idx]);
              } else if (ys >= ny) {
                v = f[OPP[i] * N + idx] + 6 * W[i] * CX[i] * uw;
              } else {
                const s = ys * nx + xs;
                const c = cell[s];
                if (c === FLUID) {
                  v = f[i * N + s];
                } else {
                  const fo = f[OPP[i] * N + idx];
                  if (c === GROUND) {
                    v = fo + 6 * W[i] * CX[i] * uw; // moving-wall bounce-back
                  } else {
                    v = fo; // half-way bounce-back on the body
                    sumFx[c] -= 2 * CX[i] * fo; // momentum exchange
                    sumFy[c] -= 2 * CY[i] * fo;
                  }
                }
              }
              fi[i] = v;
              rho += v;
              mx += CX[i] * v;
              my += CY[i] * v;
            }

            let ux = mx / rho;
            let uy = my / rho;
            if (!(rho > 0.5 && rho < 2) || ux * ux + uy * uy > 0.16) {
              // Safety valve for extreme user drawings: calm this cell down instead of
              // letting one bad cell blow up the whole field. Counted for diagnostics.
              if (!Number.isFinite(rho)) { bad = true; continue; }
              this.clamped++;
              rho = Math.min(2, Math.max(0.5, rho));
              const sc = Math.min(1, 0.2 / Math.hypot(ux, uy));
              ux *= sc; uy *= sc;
              for (let i = 0; i < 9; i++) fi[i] = feq(i, rho, ux, uy);
            }
            // Absorbing layer before the outlet: gently steer the flow back to free stream
            // so vortices fade out instead of bouncing off the boundary.
            if (x > spongeStart) {
              const sg = 0.08 * (x - spongeStart) / this.sponge;
              ux += sg * (this.uin - ux);
              uy += sg * (this.vin - uy);
            }
            const usq = 1.5 * (ux * ux + uy * uy);

            // --- collision (BGK + Smagorinsky) ---
            let pxx = 0, pyy = 0, pxy = 0;
            for (let i = 0; i < 9; i++) {
              const cu = 3 * (CX[i] * ux + CY[i] * uy);
              const e = W[i] * rho * (1 + cu + 0.5 * cu * cu - usq);
              fe[i] = e;
              const ne = fi[i] - e;
              pxx += CX[i] * CX[i] * ne;
              pyy += CY[i] * CY[i] * ne;
              pxy += CX[i] * CY[i] * ne;
            }
            const q = Math.sqrt(pxx * pxx + pyy * pyy + 2 * pxy * pxy);
            let t0 = tau0;
            if (x > spongeStart) t0 += 1.5 * (x - spongeStart) / this.sponge;
            const tau = 0.5 * (t0 + Math.sqrt(t0 * t0 + les * q / rho));
            // Regularised collision: keep only the physical (2nd-order) part of the
            // non-equilibrium populations. Much more stable than plain BGK at low viscosity.
            const k = (1 - 1 / tau) * 4.5;
            for (let i = 0; i < 9; i++) {
              const cx = CX[i], cy = CY[i];
              const neq = W[i] * ((cx * cx - 1 / 3) * pxx + (cy * cy - 1 / 3) * pyy + 2 * cx * cy * pxy);
              g[i * N + idx] = fe[i] + k * neq;
            }

            rhoA[idx] = rho;
            uxA[idx] = ux;
            uyA[idx] = uy;
          }
        }

        this.f = g;
        this.g = f;
        this.steps++;
        this.sumSteps++;
        if (bad) this.unstable = true;
      }

      /** Bilinear velocity sample at continuous cell coords (cell centres at +0.5). */
      sampleVelocity(px, py) {
        const { nx, ny, ux, uy } = this;
        const x = px - 0.5, y = py - 0.5;
        const x0 = Math.floor(x), y0 = Math.floor(y);
        if (x0 < 0 || y0 < 0 || x0 >= nx - 1 || y0 >= ny - 1) return null;
        const tx = x - x0, ty = y - y0;
        const i00 = y0 * nx + x0, i10 = i00 + 1, i01 = i00 + nx, i11 = i01 + 1;
        const a = (1 - tx) * (1 - ty), b = tx * (1 - ty), c = (1 - tx) * ty, d = tx * ty;
        return [
          ux[i00] * a + ux[i10] * b + ux[i01] * c + ux[i11] * d,
          uy[i00] * a + uy[i10] * b + uy[i01] * c + uy[i11] * d,
        ];
      }
    }

    LBM.FLUID = FLUID;
    LBM.GROUND = GROUND;
    LBM.MAX_PARTS = MAX_PARTS;

    LBM.DEFAULT_NU = 0.015;
    LBM.DEFAULT_CS = 0.16;
    return LBM;
  }

  const LBM = lbmFactory();
  LBM.factorySource = lbmFactory.toString();

  if (typeof module !== 'undefined' && module.exports) module.exports = LBM;
  else root.LBM = LBM;
})(typeof window !== 'undefined' ? window : globalThis);
