/*
 * AeroLab — 3D lattice Boltzmann solver on the GPU (D3Q19, WebGL2).
 *
 * The same physics as lbm3d.js (the CPU reference), one draw call per step.
 * The 3D grid lives in 2D "atlas" textures: cell (x, y, z) is texel (x, y + ny * z).
 * Per ping-pong set, seven RGBA32F targets are written at once:
 *   A0..A4 = f0..f18 (four per texture), M = (rho, ux, uy, uz), F = force on body cells.
 * Needs WebGL2, EXT_color_buffer_float and at least 7 draw buffers.
 *
 * Rendering (slices, smoke) reads macroTexture() in the same WebGL context, so the
 * flow field never has to come back to the CPU. Only the forces do, a few times a
 * second, through a non-blocking pixel-buffer read-back.
 */
(function (root) {
  'use strict';

  const L = root.LBM3D.lattice;
  const MAX_PARTS = 8;
  const glslInts = (a) => a.join(', ');
  const glslVecs = (i) => `ivec3(${L.CX[i]}, ${L.CY[i]}, ${L.CZ[i]})`;
  const HEADER = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
const ivec3 C[19] = ivec3[19](${Array.from({ length: 19 }, (_, i) => glslVecs(i)).join(', ')});
const float W[19] = float[19](${L.W.map((w) => w.toFixed(10)).join(', ')});
const int OPP[19] = int[19](${glslInts(L.OPP)});
uniform ivec3 size;
ivec2 at(ivec3 p) { return ivec2(p.x, p.y + size.y * p.z); }
float feq(int i, float rho, vec3 u) {
  float cu = 3.0 * dot(vec3(C[i]), u);
  return W[i] * rho * (1.0 + cu + 0.5 * cu * cu - 1.5 * dot(u, u));
}
`;

  const VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  const OUTS = `layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
layout(location = 2) out vec4 o2;
layout(location = 3) out vec4 o3;
layout(location = 4) out vec4 o4;
layout(location = 5) out vec4 oM;
layout(location = 6) out vec4 oF;
void writeF(float f[19]) {
  o0 = vec4(f[0], f[1], f[2], f[3]); o1 = vec4(f[4], f[5], f[6], f[7]);
  o2 = vec4(f[8], f[9], f[10], f[11]); o3 = vec4(f[12], f[13], f[14], f[15]);
  o4 = vec4(f[16], f[17], f[18], 0.0);
}
`;

  const STEP = HEADER + OUTS + `
uniform sampler2D t0, t1, t2, t3, t4, tM, tF;
uniform usampler2D tCell;
uniform vec3 uin;
uniform float uw, tau0, les, spongeStart, spongeLen;
uniform bool clearForce;

float getF(int i, ivec2 a) {
  if (i < 4) return texelFetch(t0, a, 0)[i];
  if (i < 8) return texelFetch(t1, a, 0)[i - 4];
  if (i < 12) return texelFetch(t2, a, 0)[i - 8];
  if (i < 16) return texelFetch(t3, a, 0)[i - 12];
  return texelFetch(t4, a, 0)[i - 16];
}
uint cellAt(ivec3 p) { return texelFetch(tCell, at(p), 0).r; }
bool inside(ivec3 p) { return p.x >= 0 && p.y >= 0 && p.z >= 0 && p.x < size.x && p.y < size.y && p.z < size.z; }

void main() {
  ivec2 a = ivec2(gl_FragCoord.xy);
  ivec3 p = ivec3(a.x, a.y % size.y, a.y / size.y);
  uint c = texelFetch(tCell, a, 0).r;
  vec4 prevF = clearForce ? vec4(0.0) : texelFetch(tF, a, 0);
  float f[19];

  if (c != 0u) {
    // solid: keep air at rest stored (ready if the cell opens) and sum the momentum
    // the surrounding air hands to body parts (half-way bounce-back momentum exchange)
    vec3 F = vec3(0.0);
    if (c >= 2u) {
      for (int i = 1; i < 19; i++) {
        ivec3 n = p + C[i];
        if (!inside(n) || cellAt(n) != 0u) continue;
        F -= 2.0 * vec3(C[i]) * (getF(OPP[i], at(n)) - W[i]);  // gauge pressure (see lbm3d.js)
      }
    }
    for (int i = 0; i < 19; i++) f[i] = feq(i, 1.0, vec3(0.0));
    writeF(f);
    oM = vec4(1.0, 0.0, 0.0, 0.0);
    oF = prevF + vec4(F, 0.0);
    return;
  }

  vec4 here = texelFetch(tM, a, 0);
  float rho = 0.0;
  vec3 m = vec3(0.0);
  for (int i = 0; i < 19; i++) {
    ivec3 s = p - C[i];
    float v;
    if (s.x < 0) v = feq(i, 1.0, uin);
    else if (s.x >= size.x) v = feq(i, 1.0, here.yzw);
    else if (s.y < 0) v = uw != 0.0 ? feq(i, 1.0, vec3(uw, 0.0, 0.0)) : getF(OPP[i], a);
    else if (s.y >= size.y || s.z < 0 || s.z >= size.z) v = feq(i, 1.0, uin);
    else {
      uint cs = cellAt(s);
      if (cs == 0u) v = getF(i, at(s));
      else {
        float fo = getF(OPP[i], a);
        // moving road = equilibrium wall at the road's velocity (see lbm3d.js)
        v = (cs == 1u && uw != 0.0) ? feq(i, 1.0, vec3(uw, 0.0, 0.0)) : fo;
      }
    }
    f[i] = v;
    rho += v;
    m += vec3(C[i]) * v;
  }
  vec3 u = m / rho;
  if (!(rho > 0.5 && rho < 2.0) || dot(u, u) > 0.16) {
    rho = clamp(rho, 0.5, 2.0);
    float l = length(u);
    if (l > 0.2) u *= 0.2 / l;
    for (int i = 0; i < 19; i++) f[i] = feq(i, rho, u);
  }
  float t0v = tau0;
  float x = float(p.x);
  if (x > spongeStart) {
    float r = (x - spongeStart) / spongeLen;
    t0v += 1.5 * r;
    u += 0.08 * r * (uin - u);
  }
  float fe[19];
  float pxx = 0.0, pyy = 0.0, pzz = 0.0, pxy = 0.0, pxz = 0.0, pyz = 0.0;
  for (int i = 0; i < 19; i++) {
    fe[i] = feq(i, rho, u);
    float ne = f[i] - fe[i];
    vec3 ci = vec3(C[i]);
    pxx += ci.x * ci.x * ne; pyy += ci.y * ci.y * ne; pzz += ci.z * ci.z * ne;
    pxy += ci.x * ci.y * ne; pxz += ci.x * ci.z * ne; pyz += ci.y * ci.z * ne;
  }
  float qn = sqrt(pxx * pxx + pyy * pyy + pzz * pzz + 2.0 * (pxy * pxy + pxz * pxz + pyz * pyz));
  float tau = 0.5 * (t0v + sqrt(t0v * t0v + les * qn / rho));
  float k = (1.0 - 1.0 / tau) * 4.5;
  for (int i = 0; i < 19; i++) {
    vec3 ci = vec3(C[i]);
    float neq = W[i] * ((ci.x * ci.x - 1.0 / 3.0) * pxx + (ci.y * ci.y - 1.0 / 3.0) * pyy + (ci.z * ci.z - 1.0 / 3.0) * pzz
      + 2.0 * (ci.x * ci.y * pxy + ci.x * ci.z * pxz + ci.y * ci.z * pyz));
    f[i] = fe[i] + k * neq;
  }
  writeF(f);
  oM = vec4(rho, u);
  oF = vec4(0.0);
}`;

  const INIT = HEADER + OUTS + `
uniform usampler2D tCell;
uniform vec3 uin;
void main() {
  ivec2 a = ivec2(gl_FragCoord.xy);
  bool fluid = texelFetch(tCell, a, 0).r == 0u;
  vec3 u = fluid ? uin : vec3(0.0);
  float f[19];
  for (int i = 0; i < 19; i++) f[i] = feq(i, 1.0, u);
  writeF(f);
  oM = vec4(1.0, u);
  oF = vec4(0.0);
}`;

  class GpuLBM3D {
    /** Returns null if supported, otherwise a short reason. */
    static unsupportedReason(gl) {
      if (!gl) return 'WebGL2 is not available';
      if (!gl.getExtension('EXT_color_buffer_float')) return 'the graphics card cannot render to float textures';
      if (gl.getParameter(gl.MAX_DRAW_BUFFERS) < 7 || gl.getParameter(gl.MAX_COLOR_ATTACHMENTS) < 7) return 'the graphics card supports fewer than 7 render targets';
      return null;
    }

    /** @param gl a WebGL2 context shared with the 3D view, so it can draw the field directly */
    constructor(gl, nx, ny, nz, opts = {}) {
      const why = GpuLBM3D.unsupportedReason(gl);
      if (why) throw new Error(why);
      if (ny * nz > gl.getParameter(gl.MAX_TEXTURE_SIZE)) throw new Error('grid too tall for this graphics card');
      this.gl = gl;
      this.nx = nx; this.ny = ny; this.nz = nz; this.N = nx * ny * nz;
      this.W = nx; this.H = ny * nz;
      this.nu = opts.nu ?? root.LBM3D.DEFAULT_NU;
      this.cs = opts.cs ?? 0.16;
      this.sponge = Math.max(6, Math.round(nx * 0.08));
      this.movingGround = true;
      this.isGPU = true; this.is3D = true;
      this.steps = 0; this.unstable = false;
      this.cell = new Uint8Array(this.N);
      for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) this.cell[i + nx * ny * k] = 1;
      this._force = new Float32Array(this.N * 4);
      this._macroProbe = new Float32Array(4 * 64);
      this._F = { fx: new Float64Array(MAX_PARTS), fy: new Float64Array(MAX_PARTS), fz: new Float64Array(MAX_PARTS), steps: 0 };
      this._acc = 0; this._clearNext = true;
      this._build();
      this.setInlet(0.08, 0, 0);
      this._uploadCells();
      this.reset();
    }

    _shader(type, src) {
      const gl = this.gl, s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('3D solver shader: ' + gl.getShaderInfoLog(s));
      return s;
    }
    _program(fs, unis) {
      const gl = this.gl, p = gl.createProgram();
      gl.attachShader(p, this._shader(gl.VERTEX_SHADER, VERT));
      gl.attachShader(p, this._shader(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('3D solver link: ' + gl.getProgramInfoLog(p));
      const u = {};
      for (const n of unis) u[n] = gl.getUniformLocation(p, n);
      return { p, u };
    }
    _tex(internal, format, type, data) {
      const gl = this.gl, t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, this.W, this.H, 0, format, type, data);
      return t;
    }

    _build() {
      const gl = this.gl;
      this.vao = gl.createVertexArray();
      this.stepProg = this._program(STEP, ['size', 't0', 't1', 't2', 't3', 't4', 'tM', 'tF', 'tCell', 'uin', 'uw', 'tau0', 'les', 'spongeStart', 'spongeLen', 'clearForce']);
      this.initProg = this._program(INIT, ['size', 'tCell', 'uin']);
      const bufs = Array.from({ length: 7 }, (_, i) => gl.COLOR_ATTACHMENT0 + i);
      this.sets = [0, 1].map(() => {
        const t = bufs.map(() => this._tex(gl.RGBA32F, gl.RGBA, gl.FLOAT, null));
        const fb = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        t.forEach((tx, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, bufs[i], gl.TEXTURE_2D, tx, 0));
        gl.drawBuffers(bufs);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('3D solver framebuffer incomplete (not enough graphics memory?)');
        return { t, fb };
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      // smooth sampling of (rho, u) for the 3D cloud; the solver itself only uses texelFetch
      this.macroLinear = !!gl.getExtension('OES_texture_float_linear');
      if (this.macroLinear) for (const set of this.sets) {
        gl.bindTexture(gl.TEXTURE_2D, set.t[5]);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      this.cellTex = this._tex(gl.R8UI, gl.RED_INTEGER, gl.UNSIGNED_BYTE, this.cell);
      this.cur = 0;
    }

    _uploadCells() {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.W, this.H, gl.RED_INTEGER, gl.UNSIGNED_BYTE, this.cell);
    }

    setInlet(speed, yawRad = 0, pitchRad = 0) {
      this.speed = speed;
      this.uin = speed * Math.cos(pitchRad) * Math.cos(yawRad);
      this.vin = speed * Math.sin(pitchRad);
      this.win = speed * Math.cos(pitchRad) * Math.sin(yawRad);
    }

    reset() {
      const gl = this.gl, P = this.initProg;
      gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
      gl.useProgram(P.p);
      gl.bindVertexArray(this.vao);
      gl.viewport(0, 0, this.W, this.H);
      gl.uniform3i(P.u.size, this.nx, this.ny, this.nz);
      gl.uniform3f(P.u.uin, this.uin, this.vin, this.win);
      gl.activeTexture(gl.TEXTURE7); gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
      gl.uniform1i(P.u.tCell, 7);
      for (const set of this.sets) { gl.bindFramebuffer(gl.FRAMEBUFFER, set.fb); gl.drawArrays(gl.TRIANGLES, 0, 3); }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.steps = 0; this.unstable = false; this._acc = 0; this._clearNext = true;
      this._dropPending();
      for (const k of ['fx', 'fy', 'fz']) this._F[k].fill(0);
      this._F.steps = 0;
    }

    setCells(cells) {
      const { N, nx, ny } = this;
      for (let c = 0; c < N; c++) this.cell[c] = ((c / nx) | 0) % ny === 0 ? 1 : cells[c];
      this._uploadCells();
      this._acc = 0; this._clearNext = true;
      this._dropPending();
    }

    step(count = 1) {
      if (this.unstable) return;
      const gl = this.gl, P = this.stepProg, u = P.u;
      gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
      gl.useProgram(P.p);
      gl.bindVertexArray(this.vao);
      gl.viewport(0, 0, this.W, this.H);
      gl.uniform3i(u.size, this.nx, this.ny, this.nz);
      gl.uniform3f(u.uin, this.uin, this.vin, this.win);
      gl.uniform1f(u.uw, this.movingGround ? this.speed : 0);
      gl.uniform1f(u.tau0, 3 * this.nu + 0.5);
      gl.uniform1f(u.les, 18 * Math.SQRT2 * this.cs * this.cs);
      gl.uniform1f(u.spongeStart, this.nx - this.sponge);
      gl.uniform1f(u.spongeLen, this.sponge);
      ['t0', 't1', 't2', 't3', 't4', 'tM', 'tF'].forEach((n, i) => gl.uniform1i(u[n], i));
      gl.uniform1i(u.tCell, 7);
      gl.activeTexture(gl.TEXTURE7); gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
      for (let k = 0; k < count; k++) {
        const src = this.sets[this.cur], dst = this.sets[this.cur ^ 1];
        for (let i = 0; i < 7; i++) { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, src.t[i]); }
        gl.uniform1i(u.clearForce, this._clearNext ? 1 : 0);
        this._clearNext = false;
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.cur ^= 1;
        this.steps++; this._acc++;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    /** The current (rho, ux, uy, uz) atlas texture, for drawing slices and moving smoke. */
    macroTexture() { return this.sets[this.cur].t[5]; }

    _dropPending() { if (this._fence) { this.gl.deleteSync(this._fence); this._fence = null; } }

    /** Blocking read of the accumulated forces (tests). */
    syncNow() {
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sets[this.cur].fb);
      gl.readBuffer(gl.COLOR_ATTACHMENT6);
      gl.readPixels(0, 0, this.W, this.H, gl.RGBA, gl.FLOAT, this._force);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._absorb(this._acc);
      this._acc = 0; this._clearNext = true;
    }

    /** Wait until the GPU has finished every queued step (speed test); reads one texel. */
    finish() {
      const gl = this.gl, px = new Float32Array(4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sets[this.cur].fb);
      gl.readBuffer(gl.COLOR_ATTACHMENT5);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    /** Blocking read of the (rho, ux, uy, uz) field (tests). */
    readMacro() {
      const gl = this.gl, out = new Float32Array(this.N * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sets[this.cur].fb);
      gl.readBuffer(gl.COLOR_ATTACHMENT5);
      gl.readPixels(0, 0, this.W, this.H, gl.RGBA, gl.FLOAT, out);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return out;
    }

    /** Non-blocking force read-back; call every frame, it collects when the GPU is done. */
    sync() {
      const gl = this.gl;
      if (!this._pbo) {
        this._pbo = gl.createBuffer();
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this._pbo);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, this.N * 16, gl.STREAM_READ);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      }
      if (this._fence) {
        if (gl.clientWaitSync(this._fence, 0, 0) === gl.TIMEOUT_EXPIRED) return 'pending';
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this._pbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this._force);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.deleteSync(this._fence); this._fence = null;
        this._absorb(this._fenceSteps);
        this._checkStable();
      }
      if (this._acc < 30) return 'ready'; // read forces every ~30 steps or more
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sets[this.cur].fb);
      gl.readBuffer(gl.COLOR_ATTACHMENT6);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this._pbo);
      gl.readPixels(0, 0, this.W, this.H, gl.RGBA, gl.FLOAT, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      this._fenceSteps = this._acc;
      this._acc = 0; this._clearNext = true;
      return 'started';
    }

    /** Cheap NaN check: read a strip of the field behind the car. */
    _checkStable() {
      const gl = this.gl, n = 64;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sets[this.cur].fb);
      gl.readBuffer(gl.COLOR_ATTACHMENT5);
      const y = Math.floor(this.ny / 3) + this.ny * Math.floor(this.nz / 2);
      gl.readPixels(Math.max(0, Math.floor(this.nx * 0.6) - n / 2), y, Math.min(n, this.nx), 1, gl.RGBA, gl.FLOAT, this._macroProbe);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      for (let i = 0; i < this._macroProbe.length; i += 4) if (!Number.isFinite(this._macroProbe[i]) || !(this._macroProbe[i] > 0)) { this.unstable = true; break; }
    }

    _absorb(steps) {
      if (!(steps > 0)) return;
      const F = this._F, f = this._force, cell = this.cell;
      F.fx.fill(0); F.fy.fill(0); F.fz.fill(0);
      for (let c = 0; c < this.N; c++) {
        const p = cell[c];
        if (p < 2) continue;
        F.fx[p] += f[c * 4] / steps; F.fy[p] += f[c * 4 + 1] / steps; F.fz[p] += f[c * 4 + 2] / steps;
      }
      F.steps += steps;
    }

    /** Average force per part since the last call (steps = 0 if nothing new arrived). */
    readForces() {
      const F = this._F, out = { fx: Float64Array.from(F.fx), fy: Float64Array.from(F.fy), fz: Float64Array.from(F.fz), steps: F.steps };
      F.steps = 0;
      return out;
    }

    destroy() {
      const gl = this.gl;
      this._dropPending();
      for (const s of this.sets) { s.t.forEach((t) => gl.deleteTexture(t)); gl.deleteFramebuffer(s.fb); }
      gl.deleteTexture(this.cellTex);
      if (this._pbo) gl.deleteBuffer(this._pbo);
    }
  }

  GpuLBM3D.MAX_PARTS = MAX_PARTS;
  root.GpuLBM3D = GpuLBM3D;
})(typeof window !== 'undefined' ? window : globalThis);
