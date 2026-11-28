/*
 * AeroLab — GPU lattice Boltzmann solver (WebGL2).
 *
 * Same physics and the same public interface as the CPU solver in lbm.js, so the
 * app can swap one for the other. Every step is one full-screen draw call: a
 * fragment shader per cell does pull-streaming, boundaries, regularised BGK +
 * Smagorinsky collision, and (for body cells) the momentum-exchange force.
 *
 * Storage (ping-pong, two sets): A = f0..f3, B = f4..f7, C = (f8, rho, ux, uy),
 * F = accumulated force on body cells (fx, fy). All RGBA32F.
 * The CPU copies of rho/ux/uy and the per-part forces are refreshed by sync(),
 * which the app calls once per animation frame after a batch of steps. sync() is
 * asynchronous (pixel-buffer read-back + fence, so the page never waits on the GPU);
 * syncNow() is the blocking version the tests use.
 *
 * Needs WebGL2 + EXT_color_buffer_float. Use GpuLBM.isSupported() first.
 */
(function (root) {
  'use strict';

  const W = [4 / 9, 1 / 9, 1 / 9, 1 / 9, 1 / 9, 1 / 36, 1 / 36, 1 / 36, 1 / 36];
  const CX = [0, 1, 0, -1, 0, 1, -1, -1, 1];
  const CY = [0, 0, 1, 0, -1, 1, 1, -1, -1];
  const MAX_PARTS = 8;

  const VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  const FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;

uniform sampler2D tA, tB, tC, tF;
uniform usampler2D tCell;
uniform ivec2 size;
uniform vec2 uin;
uniform float uw, tau0, les, spongeStart, spongeLen;
uniform bool clearForce;

layout(location = 0) out vec4 oA;
layout(location = 1) out vec4 oB;
layout(location = 2) out vec4 oC;
layout(location = 3) out vec4 oF;

const ivec2 C[9] = ivec2[9](ivec2(0,0), ivec2(1,0), ivec2(0,1), ivec2(-1,0), ivec2(0,-1),
                            ivec2(1,1), ivec2(-1,1), ivec2(-1,-1), ivec2(1,-1));
const float W[9] = float[9](4.0/9.0, 1.0/9.0, 1.0/9.0, 1.0/9.0, 1.0/9.0,
                            1.0/36.0, 1.0/36.0, 1.0/36.0, 1.0/36.0);
const int OPP[9] = int[9](0, 3, 4, 1, 2, 7, 8, 5, 6);

float getF(int i, ivec2 p) {
  if (i < 4) return texelFetch(tA, p, 0)[i];
  if (i < 8) return texelFetch(tB, p, 0)[i - 4];
  return texelFetch(tC, p, 0).x;
}
float feq(int i, float rho, vec2 u) {
  float cu = 3.0 * dot(vec2(C[i]), u);
  return W[i] * rho * (1.0 + cu + 0.5 * cu * cu - 1.5 * dot(u, u));
}
uint cellAt(ivec2 p) { return texelFetch(tCell, p, 0).r; }

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  uint c = cellAt(p);
  vec4 prevF = clearForce ? vec4(0.0) : texelFetch(tF, p, 0);

  if (c != 0u) {
    // Solid cell: store air at rest (so it is ready if the cell opens up later)
    // and, for body parts, add up the momentum the surrounding air hands to it.
    vec2 F = vec2(0.0);
    if (c >= 2u) {
      for (int i = 1; i < 9; i++) {
        ivec2 n = p + C[i];
        if (n.x < 0 || n.y < 0 || n.x >= size.x || n.y >= size.y) continue;
        if (cellAt(n) != 0u) continue;
        F -= 2.0 * vec2(C[i]) * getF(OPP[i], n);
      }
    }
    oA = vec4(feq(0, 1.0, vec2(0)), feq(1, 1.0, vec2(0)), feq(2, 1.0, vec2(0)), feq(3, 1.0, vec2(0)));
    oB = vec4(feq(4, 1.0, vec2(0)), feq(5, 1.0, vec2(0)), feq(6, 1.0, vec2(0)), feq(7, 1.0, vec2(0)));
    oC = vec4(feq(8, 1.0, vec2(0)), 1.0, 0.0, 0.0);
    oF = prevF + vec4(F, 0.0, 0.0);
    return;
  }

  // --- pull streaming with boundaries ---
  float fi[9];
  float rho = 0.0;
  vec2 m = vec2(0.0);
  vec4 here = texelFetch(tC, p, 0);
  for (int i = 0; i < 9; i++) {
    ivec2 s = p - C[i];
    float v;
    if (s.x < 0 || s.y < 0) {
      v = feq(i, 1.0, uin);                                   // inlet + top: free stream
    } else if (s.x >= size.x) {
      v = feq(i, 1.0, here.zw);                               // outlet: fixed pressure
    } else if (s.y >= size.y) {
      v = getF(OPP[i], p) + 6.0 * W[i] * float(C[i].x) * uw;
    } else {
      uint cs = cellAt(s);
      if (cs == 0u) v = getF(i, s);
      else {
        float fo = getF(OPP[i], p);
        v = cs == 1u ? fo + 6.0 * W[i] * float(C[i].x) * uw : fo;   // moving road / body bounce-back
      }
    }
    fi[i] = v;
    rho += v;
    m += vec2(C[i]) * v;
  }
  vec2 u = m / rho;

  // safety valve (same as the CPU solver)
  if (!(rho > 0.5 && rho < 2.0) || dot(u, u) > 0.16) {
    rho = clamp(rho, 0.5, 2.0);
    float l = length(u);
    if (l > 0.2) u *= 0.2 / l;
    for (int i = 0; i < 9; i++) fi[i] = feq(i, rho, u);
  }

  // absorbing layer before the outlet
  float t0 = tau0;
  float x = float(p.x);
  if (x > spongeStart) {
    float r = (x - spongeStart) / spongeLen;
    t0 += 1.5 * r;
    u += 0.08 * r * (uin - u);
  }

  // regularised BGK + Smagorinsky
  float fe[9];
  float pxx = 0.0, pyy = 0.0, pxy = 0.0;
  for (int i = 0; i < 9; i++) {
    fe[i] = feq(i, rho, u);
    float ne = fi[i] - fe[i];
    vec2 ci = vec2(C[i]);
    pxx += ci.x * ci.x * ne;
    pyy += ci.y * ci.y * ne;
    pxy += ci.x * ci.y * ne;
  }
  float Q = sqrt(pxx * pxx + pyy * pyy + 2.0 * pxy * pxy);
  float tau = 0.5 * (t0 + sqrt(t0 * t0 + les * Q / rho));
  float k = (1.0 - 1.0 / tau) * 4.5;
  float post[9];
  for (int i = 0; i < 9; i++) {
    vec2 ci = vec2(C[i]);
    post[i] = fe[i] + k * W[i] * ((ci.x * ci.x - 1.0/3.0) * pxx + (ci.y * ci.y - 1.0/3.0) * pyy + 2.0 * ci.x * ci.y * pxy);
  }
  oA = vec4(post[0], post[1], post[2], post[3]);
  oB = vec4(post[4], post[5], post[6], post[7]);
  oC = vec4(post[8], rho, u);
  oF = vec4(0.0);
}`;

  function feq(i, rho, ux, uy) {
    const cu = 3 * (CX[i] * ux + CY[i] * uy);
    return W[i] * rho * (1 + cu + 0.5 * cu * cu - 1.5 * (ux * ux + uy * uy));
  }

  class GpuLBM {
    static isSupported() {
      try {
        const gl = document.createElement('canvas').getContext('webgl2');
        return !!(gl && gl.getExtension('EXT_color_buffer_float') && gl.getParameter(gl.MAX_DRAW_BUFFERS) >= 4);
      } catch { return false; }
    }

    /** True when WebGL runs in software (no real graphics card): the CPU solver is faster then. */
    static isSoftware() {
      try {
        const gl = document.createElement('canvas').getContext('webgl2');
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        const r = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
        return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(r);
      } catch { return false; }
    }

    constructor(nx, ny, opts = {}) {
      this.nx = nx; this.ny = ny; this.N = nx * ny;
      this.nu = opts.nu ?? 0.015;
      this.cs = opts.cs ?? 0.16;
      this.sponge = Math.max(8, Math.round(nx * 0.07));
      this.movingGround = true;
      this.cell = new Uint8Array(this.N);
      this.rho = new Float32Array(this.N).fill(1);
      this.ux = new Float32Array(this.N);
      this.uy = new Float32Array(this.N);
      this.steps = 0; this.unstable = false; this.clamped = 0;
      this.isGPU = true;
      this._macro = new Float32Array(this.N * 4);
      this._force = new Float32Array(this.N * 4);
      this._fx = new Float64Array(MAX_PARTS); this._fy = new Float64Array(MAX_PARTS);
      this._accSteps = 0; this._readSteps = 0; this._clearNext = true;
      for (let x = 0; x < nx; x++) this.cell[(ny - 1) * nx + x] = 1;

      const canvas = opts.canvas || document.createElement('canvas');
      canvas.width = 1; canvas.height = 1;
      const gl = canvas.getContext('webgl2', { antialias: false, depth: false, stencil: false, alpha: false, preserveDrawingBuffer: false });
      if (!gl || !gl.getExtension('EXT_color_buffer_float')) throw new Error('WebGL2 float render targets not available');
      this.gl = gl;
      this._buildProgram();
      this._buildTargets();
      this.setInlet(0.08, 0);
      this._uploadCells();
      this.reset();
    }

    _buildProgram() {
      const gl = this.gl;
      const sh = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader: ' + gl.getShaderInfoLog(s));
        return s;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
      gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('Link: ' + gl.getProgramInfoLog(prog));
      this.prog = prog;
      this.vao = gl.createVertexArray();
      this.u = {};
      for (const n of ['tA', 'tB', 'tC', 'tF', 'tCell', 'size', 'uin', 'uw', 'tau0', 'les', 'spongeStart', 'spongeLen', 'clearForce']) {
        this.u[n] = gl.getUniformLocation(prog, n);
      }
    }

    _tex(internal, format, type, data) {
      const gl = this.gl;
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, this.nx, this.ny, 0, format, type, data);
      return t;
    }

    _buildTargets() {
      const gl = this.gl;
      this.sets = [0, 1].map(() => {
        const t = [0, 1, 2, 3].map(() => this._tex(gl.RGBA32F, gl.RGBA, gl.FLOAT, null));
        const fb = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        t.forEach((tx, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, tx, 0));
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2, gl.COLOR_ATTACHMENT3]);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Framebuffer incomplete');
        return { t, fb };
      });
      this.cur = 0;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      this.cellTex = this._tex(gl.R8UI, gl.RED_INTEGER, gl.UNSIGNED_BYTE, this.cell);
    }

    _uploadCells() {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.nx, this.ny, gl.RED_INTEGER, gl.UNSIGNED_BYTE, this.cell);
    }

    setInlet(speed, angleRad) {
      this.speed = speed;
      this.uin = speed * Math.cos(angleRad);
      this.vin = -speed * Math.sin(angleRad);
    }

    /** Uniform free-stream flow everywhere (air at rest inside solids). */
    reset() {
      const { N, gl } = this;
      const a = new Float32Array(N * 4), b = new Float32Array(N * 4), c = new Float32Array(N * 4);
      const eqF = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => feq(i, 1, this.uin, this.vin));
      const eqR = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => feq(i, 1, 0, 0));
      for (let i = 0; i < N; i++) {
        const fluid = this.cell[i] === 0;
        const e = fluid ? eqF : eqR;
        a.set([e[0], e[1], e[2], e[3]], i * 4);
        b.set([e[4], e[5], e[6], e[7]], i * 4);
        c.set([e[8], 1, fluid ? this.uin : 0, fluid ? this.vin : 0], i * 4);
        this.rho[i] = 1; this.ux[i] = fluid ? this.uin : 0; this.uy[i] = fluid ? this.vin : 0;
      }
      for (const set of this.sets) {
        for (const [k, data] of [[0, a], [1, b], [2, c], [3, new Float32Array(N * 4)]]) {
          gl.bindTexture(gl.TEXTURE_2D, set.t[k]);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.nx, this.ny, gl.RGBA, gl.FLOAT, data);
        }
      }
      this.steps = 0; this.unstable = false; this.clamped = 0;
      this._accSteps = 0; this._readSteps = 0; this._clearNext = true;
      this._fx.fill(0); this._fy.fill(0);
    }

    setCells(cells) {
      const { N, nx, ny } = this;
      for (let i = 0; i < N; i++) {
        let c = cells[i];
        if (i >= (ny - 1) * nx) c = 1;
        if (c !== 0) { this.ux[i] = 0; this.uy[i] = 0; this.rho[i] = 1; }
        this.cell[i] = c;
      }
      this._uploadCells();
      this._clearNext = true; this._accSteps = 0;
    }

    step(count = 1) {
      if (this.unstable) return;
      const gl = this.gl, u = this.u;
      gl.useProgram(this.prog);
      gl.bindVertexArray(this.vao);
      gl.viewport(0, 0, this.nx, this.ny);
      gl.uniform2i(u.size, this.nx, this.ny);
      gl.uniform2f(u.uin, this.uin, this.vin);
      gl.uniform1f(u.uw, this.movingGround ? this.speed : 0);
      gl.uniform1f(u.tau0, 3 * this.nu + 0.5);
      gl.uniform1f(u.les, 18 * Math.SQRT2 * this.cs * this.cs);
      gl.uniform1f(u.spongeStart, this.nx - this.sponge);
      gl.uniform1f(u.spongeLen, this.sponge);
      gl.uniform1i(u.tA, 0); gl.uniform1i(u.tB, 1); gl.uniform1i(u.tC, 2); gl.uniform1i(u.tF, 3); gl.uniform1i(u.tCell, 4);
      gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
      for (let k = 0; k < count; k++) {
        const src = this.sets[this.cur], dst = this.sets[this.cur ^ 1];
        for (let i = 0; i < 4; i++) { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, src.t[i]); }
        gl.uniform1i(u.clearForce, this._clearNext ? 1 : 0);
        this._clearNext = false;
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.cur ^= 1;
        this.steps++;
        this._accSteps++;
      }
    }

    /** Blocking read-back of rho/ux/uy and the accumulated forces (used by tests). */
    syncNow() {
      const gl = this.gl, { nx, ny } = this;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sets[this.cur].fb);
      gl.readBuffer(gl.COLOR_ATTACHMENT2);
      gl.readPixels(0, 0, nx, ny, gl.RGBA, gl.FLOAT, this._macro);
      const steps = this._accSteps;
      if (steps > 0) {
        gl.readBuffer(gl.COLOR_ATTACHMENT3);
        gl.readPixels(0, 0, nx, ny, gl.RGBA, gl.FLOAT, this._force);
        this._accSteps = 0;
        this._clearNext = true;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._absorb(steps);
    }

    /**
     * Non-blocking read-back, called once per frame: collects the copy started on an
     * earlier frame (if the GPU has finished it) and starts the next one. Returns
     * 'ready' when fresh data arrived, 'pending' while the GPU is still busy.
     */
    sync() {
      const gl = this.gl, { nx, ny } = this;
      if (!this._pbo) {
        const bytes = this.N * 16;
        this._pbo = [0, 1].map(() => {
          const b = gl.createBuffer();
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, b);
          gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ);
          return b;
        });
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      }
      let state = 'ready';
      if (this._fence) {
        const st = gl.clientWaitSync(this._fence, 0, 0);
        if (st === gl.TIMEOUT_EXPIRED) return 'pending';
        gl.deleteSync(this._fence);
        this._fence = null;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this._pbo[0]);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this._macro);
        if (this._fenceSteps > 0) {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this._pbo[1]);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this._force);
        }
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        this._absorb(this._fenceSteps);
      } else state = 'started';
      // start the next copy
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sets[this.cur].fb);
      gl.readBuffer(gl.COLOR_ATTACHMENT2);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this._pbo[0]);
      gl.readPixels(0, 0, nx, ny, gl.RGBA, gl.FLOAT, 0);
      this._fenceSteps = this._accSteps;
      if (this._fenceSteps > 0) {
        gl.readBuffer(gl.COLOR_ATTACHMENT3);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this._pbo[1]);
        gl.readPixels(0, 0, nx, ny, gl.RGBA, gl.FLOAT, 0);
        this._accSteps = 0;
        this._clearNext = true;
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      return state;
    }

    /** Unpack a read-back: fields into rho/ux/uy, forces summed per part. */
    _absorb(steps) {
      const { N } = this, m = this._macro;
      let bad = false;
      for (let i = 0; i < N; i++) {
        const r = m[i * 4 + 1];
        if (!(r > 0) || !Number.isFinite(r)) bad = true;
        this.rho[i] = r; this.ux[i] = m[i * 4 + 2]; this.uy[i] = m[i * 4 + 3];
      }
      if (bad) this.unstable = true;
      if (steps > 0) {
        this._fx.fill(0); this._fy.fill(0);
        const f = this._force, cell = this.cell;
        for (let i = 0; i < N; i++) {
          const c = cell[i];
          if (c < 2) continue;
          this._fx[c] += f[i * 4] / steps;
          this._fy[c] += f[i * 4 + 1] / steps;
        }
        this._readSteps = steps;
      }
    }

    /** Average force per part over the steps in the latest read-back (steps = 0 if none since the last call). */
    readForces() {
      const out = { fx: Float64Array.from(this._fx), fy: Float64Array.from(this._fy), steps: this._readSteps };
      this._readSteps = 0;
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

    destroy() {
      if (this._fence) this.gl.deleteSync(this._fence);
      const ext = this.gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
    }
  }

  GpuLBM.MAX_PARTS = MAX_PARTS;
  root.GpuLBM = GpuLBM;
})(typeof window !== 'undefined' ? window : globalThis);
