/*
 * AeroLab — drawing the 3D airflow (WebGL2), in the same context as View3D and GpuLBM3D.
 *
 * Reads the solver's (rho, ux, uy, uz) atlas texture directly on the GPU, so nothing
 * about the flow comes back to the CPU:
 *   - a 3D "cloud" (ray-marched volume): air faster or slower than the wind glows in the
 *     speed colours, air at wind speed stays clear; also pressure, or swirl coloured by
 *     its direction around the flow axis (shows the trailing vortices);
 *   - a slice through the air (side, top or cross-section) coloured by speed,
 *     pressure or swirl (vorticity around the axis that points through the slice);
 *   - smoke: streams from a grid of nozzles ahead of the car, like a real smoke rake,
 *     carried by the simulated velocity and coloured by speed.
 *
 * Grid ↔ metres follows Voxel.gridFor: cell centre (i, j, k) sits at
 * x = x0 + (i + 0.5)s, y = (j - 0.5)s, z = (k + 0.5 - nz/2)s.
 */
(function (root) {
  'use strict';

  const COMMON = `
uniform ivec3 size;
uniform sampler2D tM;
uniform highp usampler2D tCell;
uniform vec4 grid;     // x0, s, nz/2, unused
ivec2 at(ivec3 p) { return ivec2(p.x, p.y + size.y * p.z); }
vec4 m(ivec3 p) { return texelFetch(tM, at(clamp(p, ivec3(0), size - 1)), 0); }
// trilinear sample; p in cell-centre units
vec4 macroAt(vec3 p) {
  vec3 q = clamp(p, vec3(0.0), vec3(size) - 1.001);
  ivec3 b = ivec3(floor(q)); vec3 f = q - vec3(b);
  vec4 c00 = mix(m(b), m(b + ivec3(1, 0, 0)), f.x), c10 = mix(m(b + ivec3(0, 1, 0)), m(b + ivec3(1, 1, 0)), f.x);
  vec4 c01 = mix(m(b + ivec3(0, 0, 1)), m(b + ivec3(1, 0, 1)), f.x), c11 = mix(m(b + ivec3(0, 1, 1)), m(b + ivec3(1, 1, 1)), f.x);
  return mix(mix(c00, c10, f.y), mix(c01, c11, f.y), f.z);
}
uint cellAt(vec3 p) { return texelFetch(tCell, at(clamp(ivec3(floor(p + 0.5)), ivec3(0), size - 1)), 0).r; }
vec3 toMetres(vec3 c) { return vec3(grid.x + (c.x + 0.5) * grid.y, (c.y - 0.5) * grid.y, (c.z + 0.5 - grid.z) * grid.y); }
vec3 toCell(vec3 w) { return vec3((w.x - grid.x) / grid.y - 0.5, w.y / grid.y + 0.5, w.z / grid.y + grid.z - 0.5); }
vec3 turbo(float t) {
  t = clamp(0.05 + 0.9 * t, 0.0, 1.0);
  return clamp(vec3(
    0.13572138 + t * (4.6153926 + t * (-42.66032258 + t * (132.13108234 + t * (-152.94239396 + t * 59.28637943)))),
    0.09140261 + t * (2.19418839 + t * (4.84296658 + t * (-14.18503333 + t * (4.27729857 + t * 2.82956604)))),
    0.1066733 + t * (12.64194608 + t * (-60.58204836 + t * (110.36276771 + t * (-89.90310912 + t * 27.34824973))))), 0.0, 1.0);
}
vec3 diverging(float v) {
  v = clamp(v, -1.0, 1.0);
  vec3 a = vec3(150, 220, 255) / 255.0, b = vec3(40, 120, 225) / 255.0, c = vec3(16, 19, 24) / 255.0, d = vec3(220, 70, 45) / 255.0, e = vec3(255, 214, 140) / 255.0;
  if (v < -0.55) return mix(a, b, (v + 1.0) / 0.45);
  if (v < 0.0) return mix(b, c, (v + 0.55) / 0.55);
  if (v < 0.55) return mix(c, d, v / 0.55);
  return mix(d, e, (v - 0.55) / 0.45);
}
`;

  const SLICE_VS = `#version 300 es
precision highp float;
in vec3 aPos;
uniform mat4 uVP;
out vec3 vW;
void main() { vW = aPos; gl_Position = uVP * vec4(aPos, 1.0); }`;

  const SLICE_FS = `#version 300 es
precision highp float;
precision highp int;
${COMMON}
in vec3 vW;
uniform int mode;      // 0 speed, 1 pressure, 2 swirl
uniform int axis;      // the slice's normal: 0 x (cross-section), 1 y (top), 2 z (side)
uniform float u0, alpha;
out vec4 o;
void main() {
  vec3 c = toCell(vW);
  if (cellAt(c) != 0u) discard;
  vec4 q = macroAt(c);
  vec3 col;
  if (mode == 0) col = turbo(length(q.yzw) / (1.6 * u0));
  else if (mode == 1) {
    // pressure coefficient against the undisturbed air just after the inlet (the tunnel has a
    // small overall pressure drop from inlet to outlet, so rho = 1 is not the reference)
    float ref = macroAt(vec3(2.0, float(size.y) * 0.75, float(size.z) * 0.5)).x;
    col = diverging(((q.x - ref) / 3.0) / (0.5 * u0 * u0) / 1.1);
  }
  else {
    vec3 dx = vec3(1, 0, 0), dy = vec3(0, 1, 0), dz = vec3(0, 0, 1);
    vec3 gx = (macroAt(c + dx).yzw - macroAt(c - dx).yzw) * 0.5;
    vec3 gy = (macroAt(c + dy).yzw - macroAt(c - dy).yzw) * 0.5;
    vec3 gz = (macroAt(c + dz).yzw - macroAt(c - dz).yzw) * 0.5;
    float w = axis == 0 ? gy.z - gz.y : axis == 1 ? gz.x - gx.z : gx.y - gy.x;
    col = diverging(w / (0.12 * u0));
  }
  // faint cell grid so the resolution is honest
  vec3 fr = abs(fract(c + 0.5) - 0.5);
  float e = axis == 0 ? min(fr.y, fr.z) : axis == 1 ? min(fr.x, fr.z) : min(fr.x, fr.y);
  col *= 0.94 + 0.06 * smoothstep(0.0, 0.06, e);
  o = vec4(col, alpha);
}`;

  // ray-marched volume through a box around the car (drawn as the box's back faces)
  const VOL_FS = `#version 300 es
precision highp float;
precision highp int;
${COMMON}
in vec3 vW;
uniform vec3 eye, bmin, bmax;
uniform int mode;
uniform float u0, stepM, gain;
out vec4 o;
// bilinear inside a z-slab with the texture unit (if float filtering exists), then mixed across z
vec4 lin(vec3 c) {
  // stay in the air: never blend in the road layer (stored at rest) below the first air cell
  vec3 q = clamp(c, vec3(0.0, 1.0, 0.0), vec3(size) - 1.0);
  float kz = min(floor(q.z), float(size.z) - 2.0), fz = q.z - kz;
  vec2 inv = 1.0 / vec2(float(size.x), float(size.y * size.z));
  vec2 a = vec2(q.x + 0.5, q.y + float(size.y) * kz + 0.5) * inv;
  return mix(texture(tM, a), texture(tM, a + vec2(0.0, float(size.y) * inv.y)), fz);
}
float hash(vec2 p) { p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
void main() {
  vec3 rd = normalize(vW - eye), inv = 1.0 / rd;
  vec3 t0 = (bmin - eye) * inv, t1 = (bmax - eye) * inv, lo = min(t0, t1), hi = max(t0, t1);
  float tn = max(max(lo.x, lo.y), max(lo.z, 0.0)), tf = min(min(hi.x, hi.y), hi.z);
  if (tf <= tn) discard;
  float ref = m(ivec3(2, size.y * 3 / 4, size.z / 2)).x;
  float wScale = 0.12 * u0;
  vec4 acc = vec4(0.0);
  float t = tn + stepM * hash(gl_FragCoord.xy);
  for (int i = 0; i < 320; i++) {
    if (t > tf || acc.a > 0.97) break;
    vec3 c = toCell(eye + rd * t);
    if (cellAt(c) != 0u) break;               // the car and the road hide what is behind them
    vec4 q = lin(c);
    vec3 col; float a;
    if (mode == 0) {
      float sp = length(q.yzw) / u0, d = sp - 1.0;
      a = d < 0.0 ? smoothstep(0.12, 0.75, -d) : 0.8 * smoothstep(0.05, 0.35, d);
      a *= smoothstep(0.03, 0.2, sp);          // leave out the near-still air in the thin layer on the car
      col = turbo(sp / 1.6);
    } else if (mode == 1) {
      float cp = ((q.x - ref) / 3.0) / (0.5 * u0 * u0);
      a = smoothstep(0.12, 0.8, abs(cp));
      col = diverging(cp / 1.1);
    } else {
      // rotation around the flow direction only (streamwise vorticity): that picks out the
      // trailing vortices and leaves out the shear in the thin layers on the car and road
      vec3 ey = vec3(0, 1, 0), ez = vec3(0, 0, 1);
      float dwdy = (lin(c + ey).w - lin(c - ey).w) * 0.5, dvdz = (lin(c + ez).z - lin(c - ez).z) * 0.5;
      float wx = dwdy - dvdz;
      a = smoothstep(0.25, 1.1, abs(wx) / wScale);
      col = diverging(wx / (0.5 * wScale));      // red / blue = turning one way / the other around the flow
    }
    float al = 1.0 - exp(-gain * a * stepM / grid.y);
    acc.rgb += (1.0 - acc.a) * al * col;
    acc.a += (1.0 - acc.a) * al;
    t += stepM;
  }
  if (acc.a < 0.004) discard;
  o = acc;                                     // premultiplied alpha
}`;

  // puts the reduced-resolution cloud on screen (premultiplied alpha, smooth upscaling)
  const COMP_FS = `#version 300 es
precision highp float;
uniform sampler2D tV;
uniform vec2 screen;
out vec4 o;
void main() { o = texture(tV, gl_FragCoord.xy / screen); }`;

  const PART_VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  // particle state: xyz in cells, w = age in steps
  const PART_FS = `#version 300 es
precision highp float;
precision highp int;
${COMMON}
uniform sampler2D tP;
uniform float dt, seed, life, scatter, u0in;
uniform vec4 rake;       // y0, y1, z0, z1 (cells)
uniform float rakeX, xEnd;
uniform ivec2 nozzles;   // across, up
uniform int texW;
out vec4 o;
float hash(vec2 p) { p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
// every particle belongs to one nozzle of the rake, so the smoke forms continuous streams
vec4 spawn(vec2 id) {
  int n = (int(id.x) + int(id.y) * texW) % (nozzles.x * nozzles.y);
  vec2 cell = vec2(float(n % nozzles.x), float(n / nozzles.x));
  float a = hash(id + seed), b = hash(id * 1.7 + seed + 3.1), c = hash(id * 2.3 + seed + 7.7);
  float y = mix(rake.x, rake.y, (cell.y + 0.5) / float(nozzles.y)) + (b - 0.5) * 0.15;
  float z = mix(rake.z, rake.w, (cell.x + 0.5) / float(nozzles.x)) + (c - 0.5) * 0.15;
  // at the start, queue particles upstream of the rake (they drift in at wind speed), so the
  // streams grow out of the nozzles instead of appearing everywhere at once
  float x = scatter > 0.5 ? rakeX - a * (xEnd - rakeX) : rakeX + a * 0.8;
  return vec4(x, y, z, 0.0);
}
void main() {
  vec2 id = gl_FragCoord.xy;
  vec4 p = texelFetch(tP, ivec2(id), 0);
  if (scatter > 0.5) { o = spawn(id); return; }
  vec3 u = macroAt(p.xyz).yzw;
  // midpoint step keeps particles on the curved paths around the car
  vec3 mid = p.xyz + 0.5 * dt * u;
  vec3 np = p.xyz + dt * macroAt(mid).yzw;
  float age = p.w + dt;
  if (p.x < rakeX) { o = vec4(p.x + dt * u0in, p.yzw); return; }   // still queued upstream
  bool out_ = np.x > xEnd || np.y < 1.0 || np.y > float(size.y) - 1.5 || np.z < 0.5 || np.z > float(size.z) - 1.5;
  o = (out_ || age > life || cellAt(np) != 0u || any(isnan(np))) ? spawn(id) : vec4(np, age);
}`;

  const SMOKE_VS = `#version 300 es
precision highp float;
precision highp int;
${COMMON}
uniform sampler2D tP;
uniform int texW;
uniform mat4 uVP;
uniform float u0, streak, life, density;
out vec4 vC;
void main() {
  int i = gl_VertexID >> 1;
  vec4 p = texelFetch(tP, ivec2(i % texW, i / texW), 0);
  vec3 u = macroAt(p.xyz).yzw;
  float sp = length(u) / u0;
  vec3 c = p.xyz - ((gl_VertexID & 1) == 1 ? u * streak / u0 : vec3(0.0));
  gl_Position = uVP * vec4(toMetres(c), 1.0);
  float fade = (1.0 - smoothstep(life * 0.8, life, p.w)) * (p.x < 0.5 ? 0.0 : 1.0);
  vC = vec4(mix(turbo(sp / 1.6), vec3(1.0), 0.12), density * fade);
}`;

  const SMOKE_FS = `#version 300 es
precision highp float;
in vec4 vC;
out vec4 o;
void main() { o = vC; }`;

  class Flow3D {
    /**
     * @param view   the View3D whose GL context the solver uses
     * @param solver a GpuLBM3D on view.gl
     * @param g      the grid from Voxel.gridFor
     * @param box    the car's extent in cells {x0, x1, y1, z0, z1}
     */
    constructor(view, solver, g, box, opts = {}) {
      this.view = view; this.gl = view.gl; this.solver = solver; this.g = g; this.box = box;
      this.mode = 0;            // 0 speed, 1 pressure, 2 swirl
      this.slice = { axis: -2, t: 0.5 };  // -2 = 3D cloud, -1 = nothing, 0/1/2 = a plane (x/y/z normal) at t (0..1)
      this.smoke = true;
      this.texW = 256;
      this.count = opts.particles || 32768;
      this.nozzles = [10, 5];   // smoke rake: nozzles across, up
      this.texH = Math.ceil(this.count / this.texW);
      this.life = Math.round(g.nx / 0.08 * 1.3);  // steps for a slow particle to cross the tunnel
      const gl = this.gl;
      this.sliceProg = this._program(SLICE_VS, SLICE_FS, ['uVP', 'size', 'tM', 'tCell', 'grid', 'mode', 'axis', 'u0', 'alpha']);
      this.partProg = this._program(PART_VS, PART_FS, ['size', 'tM', 'tCell', 'grid', 'tP', 'dt', 'seed', 'life', 'scatter', 'rake', 'rakeX', 'xEnd', 'nozzles', 'texW', 'u0in']);
      this.smokeProg = this._program(SMOKE_VS, SMOKE_FS, ['size', 'tM', 'tCell', 'grid', 'tP', 'texW', 'uVP', 'u0', 'streak', 'life', 'density']);
      this.compProg = this._program(PART_VS, COMP_FS, ['tV', 'screen']);
      this.volProg = this._program(SLICE_VS, VOL_FS, ['uVP', 'size', 'tM', 'tCell', 'grid', 'eye', 'bmin', 'bmax', 'mode', 'u0', 'stepM', 'gain']);
      this.vao = gl.createVertexArray();
      this.pTex = [0, 1].map(() => {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, this.texW, this.texH, 0, gl.RGBA, gl.FLOAT, null);
        const fb = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
        return { t, fb };
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.cur = 0;
      this.sliceBuf = gl.createBuffer();
      this.sliceVao = gl.createVertexArray();
      gl.bindVertexArray(this.sliceVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.sliceBuf);
      const loc = gl.getAttribLocation(this.sliceProg.p, 'aPos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
      this.volBuf = gl.createBuffer();
      this.volVao = gl.createVertexArray();
      gl.bindVertexArray(this.volVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.volBuf);
      const vloc = gl.getAttribLocation(this.volProg.p, 'aPos');
      gl.enableVertexAttribArray(vloc);
      gl.vertexAttribPointer(vloc, 3, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
      this._sliceKey = ''; this._volKey = '';
      this.resetSmoke();
    }

    _program(vs, fs, unis) {
      const gl = this.gl;
      const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('flow shader: ' + gl.getShaderInfoLog(s)); return s; };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('flow link: ' + gl.getProgramInfoLog(p));
      const u = {};
      for (const n of unis) u[n] = gl.getUniformLocation(p, n);
      return { p, u };
    }

    _common(u) {
      const gl = this.gl, { nx, ny, nz, x0, s } = this.g;
      gl.uniform3i(u.size, nx, ny, nz);
      gl.uniform4f(u.grid, x0, s, nz / 2, 0);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.solver.macroTexture());
      gl.uniform1i(u.tM, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.solver.cellTex);
      gl.uniform1i(u.tCell, 1);
    }

    /** Where smoke is released: a rectangle ahead of the car, a bit taller and wider than it. */
    _rake() {
      const b = this.box, h = b.y1, w = b.z1 - b.z0, zc = (b.z0 + b.z1) / 2;
      return [1.2, Math.min(this.g.ny - 3, 1 + h * 1.3), zc - w * 0.6, zc + w * 0.6];
    }

    _particles(dt, scatter) {
      const gl = this.gl, P = this.partProg, u = P.u, src = this.pTex[this.cur], dst = this.pTex[this.cur ^ 1];
      gl.useProgram(P.p);
      gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
      this._common(u);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, src.t);
      gl.uniform1i(u.tP, 2);
      gl.uniform1f(u.dt, dt);
      gl.uniform1f(u.seed, (this._seed = ((this._seed || 0) + 0.6180339) % 1) * 97.0);
      gl.uniform1f(u.life, this.life);
      gl.uniform1f(u.scatter, scatter ? 1 : 0);
      gl.uniform4fv(u.rake, this._rake());
      gl.uniform1f(u.rakeX, Math.max(2, this.box.x0 - (this.box.x1 - this.box.x0) * 0.45));
      gl.uniform1f(u.xEnd, this.g.nx - this.solver.sponge - 1);
      gl.uniform2i(u.nozzles, this.nozzles[0], this.nozzles[1]);
      gl.uniform1i(u.texW, this.texW);
      gl.uniform1f(u.u0in, Math.max(0.02, this.solver.uin));
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
      gl.viewport(0, 0, this.texW, this.texH);
      gl.bindVertexArray(this.vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.cur ^= 1;
    }

    resetSmoke() { this._particles(0, true); }

    /** Move the smoke by however many solver steps ran since the last frame. */
    advance(steps) {
      if (!this.smoke || !(steps > 0)) return;
      // big jumps (a slow frame) are split so particles don't skip through thin parts
      const n = Math.min(8, Math.ceil(steps / 4));
      for (let k = 0; k < n; k++) this._particles(steps / n, false);
    }

    /** The slice rectangle in metres, cropped to the region around the car. */
    _slicePlane() {
      const g = this.g, b = this.box, { axis, t } = this.slice;
      const w = (i, j, k) => g.toMetres(i, j, k);
      const len = b.x1 - b.x0;
      const cx0 = Math.max(0, b.x0 - 0.35 * len), cx1 = Math.min(g.nx - this.solver.sponge, b.x1 + 0.9 * len);
      const cy0 = 0.5, cy1 = Math.min(g.ny - 1, Math.max(b.y1 * 2.4, b.y1 + 6));
      const cz0 = 0, cz1 = g.nz - 1;
      const lerp = (a, c, f) => a + (c - a) * f;
      let q;
      if (axis === 2) {
        const wz = b.z1 - b.z0, kk = Math.max(0.5, Math.min(g.nz - 1.5, lerp(b.z0 - 0.3 * wz, b.z1 + 0.3 * wz, t)));
        q = [w(cx0, cy0, kk), w(cx1, cy0, kk), w(cx1, cy1, kk), w(cx0, cy1, kk)];
      } else if (axis === 1) {
        const j = lerp(1.6, Math.max(2, b.y1 * 1.4), t);
        q = [w(cx0, j, cz0), w(cx1, j, cz0), w(cx1, j, cz1), w(cx0, j, cz1)];
      } else {
        const i = lerp(b.x0 - 0.2 * len, b.x1 + 0.9 * len, t);
        q = [w(i, cy0, cz0), w(i, cy0, cz1), w(i, cy1, cz1), w(i, cy1, cz0)];
      }
      return { q, metresAlong: axis === 2 ? q[0][2] : axis === 1 ? q[0][1] : q[0][0] };
    }

    /** The box the 3D cloud is drawn in (metres): around the car and its wake. */
    _volBox() {
      const g = this.g, b = this.box, len = b.x1 - b.x0, wz = b.z1 - b.z0;
      const lo = g.toMetres(Math.max(0.5, b.x0 - 0.45 * len), 0.5, Math.max(0.5, b.z0 - 0.9 * wz));
      const hi = g.toMetres(Math.min(g.nx - this.solver.sponge - 1, b.x1 + 1.7 * len), Math.min(g.ny - 1.5, Math.max(b.y1 * 2.3, b.y1 + 5)), Math.min(g.nz - 1.5, b.z1 + 0.9 * wz));
      return { lo, hi };
    }

    _volTarget(w, h) {
      const gl = this.gl;
      if (this.vt && this.vt.w === w && this.vt.h === h) return;
      if (!this.vt) {
        const t = gl.createTexture(), fb = gl.createFramebuffer();
        this.vt = { t, fb };
      }
      gl.bindTexture(gl.TEXTURE_2D, this.vt.t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.vt.fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.vt.t, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.vt.w = w; this.vt.h = h;
    }

    /** Where the slice is, in metres along its normal (for the UI label). */
    sliceInfo() { return this._slicePlane().metresAlong; }

    /** Draw into the view's current frame; call after the car is drawn. */
    draw(vp, eye) {
      const gl = this.gl;
      const key = JSON.stringify(this.slice);
      if (key !== this._sliceKey) {
        this._sliceKey = key;
        const { q } = this._slicePlane();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.sliceBuf);
        gl.bufferData(gl.ARRAY_BUFFER, Float32Array.from([...q[0], ...q[1], ...q[2], ...q[0], ...q[2], ...q[3]]), gl.DYNAMIC_DRAW);
      }
      const u0 = Math.max(1e-4, this.solver.speed);
      gl.enable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      if (this.slice.axis >= 0) {
        const P = this.sliceProg, u = P.u;
        gl.useProgram(P.p);
        this._common(u);
        gl.uniformMatrix4fv(u.uVP, false, vp);
        gl.uniform1i(u.mode, this.mode);
        gl.uniform1i(u.axis, this.slice.axis);
        gl.uniform1f(u.u0, u0);
        gl.uniform1f(u.alpha, this.smoke ? 0.82 : 0.92);
        gl.depthMask(true);
        gl.bindVertexArray(this.sliceVao);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
      if (this.slice.axis === -2 && eye) {
        const { lo, hi } = this._volBox();
        const vk = lo.join() + hi.join();
        if (vk !== this._volKey) {
          this._volKey = vk;
          const [x0, y0, z0] = lo, [x1, y1, z1] = hi;
          const V = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
          const F = [[0, 1, 2, 3], [5, 4, 7, 6], [4, 0, 3, 7], [1, 5, 6, 2], [3, 2, 6, 7], [4, 5, 1, 0]];
          const tri = [];
          for (const [a, b, c, d] of F) for (const k of [a, b, c, a, c, d]) tri.push(...V[k]);
          gl.bindBuffer(gl.ARRAY_BUFFER, this.volBuf);
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(tri), gl.DYNAMIC_DRAW);
        }
        // keep the frame rate on slower graphics cards: march in bigger steps if frames drag
        const now = performance.now(), dtf = now - (this._lastDraw || now);
        this._lastDraw = now;
        this.volScale = Math.min(3, Math.max(1, (this.volScale || 1) * (dtf > 45 ? 1.12 : dtf < 25 ? 0.97 : 1)));
        const P = this.volProg, u = P.u, s = this.g.s;
        gl.useProgram(P.p);
        this._common(u);
        gl.uniformMatrix4fv(u.uVP, false, vp);
        gl.uniform3fv(u.eye, eye);
        gl.uniform3fv(u.bmin, lo); gl.uniform3fv(u.bmax, hi);
        gl.uniform1i(u.mode, this.mode);
        gl.uniform1f(u.u0, u0);
        gl.uniform1f(u.stepM, this.volScale * Math.max(0.7 * s, (hi[0] - lo[0]) / 150));
        gl.uniform1f(u.gain, this.mode === 0 ? 0.32 : this.mode === 1 ? 0.35 : 0.5);
        // every pixel the box covers, from inside or outside: draw its far faces, no depth test
        // (the march itself stops at the car)
        // The cloud is soft, so it is marched at reduced resolution (half, or a third in low
        // power) into its own texture and then scaled up: 4–9× fewer rays.
        const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, k = this.lowPower ? 1 / 3 : 1 / 2;
        const vw = Math.max(1, Math.round(W * k)), vh = Math.max(1, Math.round(H * k));
        this._volTarget(vw, vh);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.vt.fb);
        gl.viewport(0, 0, vw, vh);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.BLEND);
        gl.enable(gl.CULL_FACE); gl.cullFace(gl.FRONT);
        gl.depthMask(false);
        gl.bindVertexArray(this.volVao);
        gl.drawArrays(gl.TRIANGLES, 0, 36);
        gl.disable(gl.CULL_FACE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, W, H);
        const C = this.compProg;
        gl.useProgram(C.p);
        gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.vt.t);
        gl.uniform1i(C.u.tV, 3);
        gl.uniform2f(C.u.screen, W, H);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.bindVertexArray(this.vao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(true);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      }
      if (this.smoke) {
        const P = this.smokeProg, u = P.u;
        gl.useProgram(P.p);
        this._common(u);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.pTex[this.cur].t);
        gl.uniform1i(u.tP, 2);
        gl.uniform1i(u.texW, this.texW);
        gl.uniformMatrix4fv(u.uVP, false, vp);
        gl.uniform1f(u.u0, u0);
        gl.uniform1f(u.streak, this.slice.axis === -2 ? 1.4 : 2.5);
        gl.uniform1f(u.life, this.life);
        gl.uniform1f(u.density, this.slice.axis >= 0 ? 0.45 : this.slice.axis === -2 ? 0.2 : 0.6);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        gl.bindVertexArray(this.vao);
        gl.drawArrays(gl.LINES, 0, this.count * 2);
        gl.depthMask(true);
      }
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    }

    destroy() {
      const gl = this.gl;
      for (const p of this.pTex) { gl.deleteTexture(p.t); gl.deleteFramebuffer(p.fb); }
      gl.deleteBuffer(this.sliceBuf); gl.deleteBuffer(this.volBuf); gl.deleteVertexArray(this.volVao);
      gl.deleteVertexArray(this.sliceVao);
      gl.deleteVertexArray(this.vao);
      if (this.vt) { gl.deleteTexture(this.vt.t); gl.deleteFramebuffer(this.vt.fb); }
      for (const P of [this.sliceProg, this.partProg, this.smokeProg, this.volProg, this.compProg]) gl.deleteProgram(P.p);
    }
  }

  root.Flow3D = Flow3D;
})(typeof window !== 'undefined' ? window : globalThis);
