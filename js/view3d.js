/*
 * AeroLab — 3D view (WebGL2, no libraries).
 *
 * Shows the car in 3D with the live airflow painted on a plane through it: the slice
 * the 2D solver actually simulates. The physics stays 2D; this view makes it easy to
 * see where that slice sits on a real car.
 *
 * Built-in cars are made 3D by extruding each 2D part across a realistic width
 * (an F1 body is narrow, its front wing wide, its wheels at the sides). Imported
 * models are drawn from their own triangles, placed with the same mapping as the slice.
 *
 * Coordinates: metres, x back from the nose (flow direction), y up from the road,
 * z across the car. Drag to orbit, wheel or pinch to zoom, double-click to reset.
 */
(function (root) {
  'use strict';

  const { PART } = root.Geometry;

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

  // ---------- tiny matrix helpers (column-major, like WebGL) ----------
  function perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0];
  }
  function lookAt(e, t, u) {
    let zx = e[0] - t[0], zy = e[1] - t[1], zz = e[2] - t[2];
    let l = Math.hypot(zx, zy, zz); zx /= l; zy /= l; zz /= l;
    let xx = u[1] * zz - u[2] * zy, xy = u[2] * zx - u[0] * zz, xz = u[0] * zy - u[1] * zx;
    l = Math.hypot(xx, xy, xz); xx /= l; xy /= l; xz /= l;
    const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    return [xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0,
      -(xx * e[0] + xy * e[1] + xz * e[2]), -(yx * e[0] + yy * e[1] + yz * e[2]), -(zx * e[0] + zy * e[1] + zz * e[2]), 1];
  }
  function mul(a, b) {
    const o = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    return o;
  }

  // ---------- shaders ----------
  const MESH_VS = `#version 300 es
in vec3 aPos; in vec3 aNor; in vec3 aCol;
uniform mat4 uVP;
out vec3 vNor; out vec3 vCol; out vec3 vPos;
void main() { vNor = aNor; vCol = aCol; vPos = aPos; gl_Position = uVP * vec4(aPos, 1.0); }`;
  const MESH_FS = `#version 300 es
precision highp float;
in vec3 vNor; in vec3 vCol; in vec3 vPos;
uniform vec3 uEye;
out vec4 o;
void main() {
  vec3 n = normalize(vNor), v = normalize(uEye - vPos);
  if (dot(n, v) < 0.0) n = -n;                      // two-sided: imported meshes aren't always closed
  vec3 L = normalize(vec3(-0.35, 0.9, 0.45));
  float d = max(dot(n, L), 0.0), hemi = 0.5 + 0.5 * n.y;
  float rim = pow(1.0 - max(dot(n, v), 0.0), 3.0);
  float spec = pow(max(dot(reflect(-L, n), v), 0.0), 24.0);
  o = vec4(vCol * (0.22 + 0.58 * d + 0.28 * hemi) + 0.16 * rim + 0.18 * spec, 1.0);
}`;
  const PLANE_VS = `#version 300 es
in vec3 aPos; in vec2 aUV;
uniform mat4 uVP;
out vec2 vUV;
void main() { vUV = aUV; gl_Position = uVP * vec4(aPos, 1.0); }`;
  const PLANE_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform vec4 uBox;   // the shown part of the slice in texture space: u0, u1, v0, v1
out vec4 o;
void main() {
  vec4 c = texture(uTex, vUV);
  if (c.a < 0.04) discard;                           // the car's cells are transparent
  vec2 q = vec2((vUV.x - uBox.x) / (uBox.y - uBox.x), (vUV.y - uBox.z) / (uBox.w - uBox.z));
  float edge = min(min(q.x, 1.0 - q.x), min(q.y, 1.0 - q.y));
  float glow = 1.0 - smoothstep(0.0, 0.008, edge);   // a bright frame around the slice
  o = vec4(mix(c.rgb, vec3(0.9, 0.95, 1.0), glow * 0.8), 0.86 * c.a);
}`;
  const GROUND_VS = `#version 300 es
in vec3 aPos;
uniform mat4 uVP;
out vec3 vPos;
void main() { vPos = aPos; gl_Position = uVP * vec4(aPos, 1.0); }`;
  const GROUND_FS = `#version 300 es
precision highp float;
in vec3 vPos;
uniform vec3 uEye;
out vec4 o;
void main() {
  vec2 g = abs(fract(vPos.xz - 0.5) - 0.5) / fwidth(vPos.xz);
  float line = 1.0 - min(min(g.x, g.y), 1.0);
  float fade = exp(-0.035 * distance(uEye.xz, vPos.xz));
  vec3 c = mix(vec3(0.07, 0.08, 0.095), vec3(0.2, 0.22, 0.26), line * fade);
  o = vec4(c, 1.0);
}`;

  // ---------- geometry builders (triangle soups: position, normal, colour) ----------
  class Soup {
    constructor() { this.p = []; this.c = []; }
    tri(a, b, c, col) { this.p.push(...a, ...b, ...c); this.c.push(...col, ...col, ...col); }
    quad(a, b, c, d, col) { this.tri(a, b, c, col); this.tri(a, c, d, col); }
    /** A 2D outline (metres, x/y) extruded between z0 and z1. */
    prism(pts, z0, z1, col) {
      if (pts.length < 3) return;
      for (const [a, b, c] of root.Mesh.triangulate(pts)) {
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
    return { pos: Float32Array.from(s.p), col: Float32Array.from(s.c), sliceZ: 0 };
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

  // ---------- the view ----------
  class View3D {
    static isSupported() {
      try { return !!document.createElement('canvas').getContext('webgl2'); } catch { return false; }
    }

    constructor(container) {
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'v3';
      this.canvas.setAttribute('aria-label', '3D view of the car with the simulated slice. Drag to rotate, scroll or pinch to zoom.');
      container.appendChild(this.canvas);
      const gl = this.canvas.getContext('webgl2', { antialias: true, alpha: false });
      if (!gl) throw new Error('WebGL2 not available');
      this.gl = gl;
      this.mesh = this._program(MESH_VS, MESH_FS, ['aPos', 'aNor', 'aCol'], ['uVP', 'uEye']);
      this.plane = this._program(PLANE_VS, PLANE_FS, ['aPos', 'aUV'], ['uVP', 'uTex', 'uBox']);
      this.ground = this._program(GROUND_VS, GROUND_FS, ['aPos'], ['uVP', 'uEye']);
      this.buf = {};
      this.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.texCanvas = document.createElement('canvas');
      this.texCtx = this.texCanvas.getContext('2d');
      this.sceneKey = null;
      this.cam = { yaw: -0.62, pitch: 0.32, dist: 9, target: [2.5, 0.5, 0] };
      this._defaultCam = null;
      this._bindInput();
    }

    _program(vs, fs, attrs, unis) {
      const gl = this.gl;
      const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const out = { p, a: {}, u: {} };
      for (const a of attrs) out.a[a] = gl.getAttribLocation(p, a);
      for (const u of unis) out.u[u] = gl.getUniformLocation(p, u);
      return out;
    }

    _vao(prog, arrays) {
      const gl = this.gl, vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const bufs = [];
      for (const [name, data, size] of arrays) {
        const b = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        const loc = prog.a[name];
        if (loc >= 0) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0); }
        bufs.push(b);
      }
      gl.bindVertexArray(null);
      return { vao, bufs, count: arrays[0][1].length / arrays[0][2] };
    }
    _free(v) { if (!v) return; const gl = this.gl; gl.deleteVertexArray(v.vao); for (const b of v.bufs) gl.deleteBuffer(b); }

    /**
     * Rebuild the 3D scene. `key` changes whenever the geometry does.
     * tunnel = {x0, x1, y0, y1} in metres; model = {pos, col?, sliceZ}; span = model length.
     */
    setScene(key, model, tunnel, span) {
      if (key === this.sceneKey) return;
      this.sceneKey = key;
      const col = model.col || (() => { const c = new Float32Array(model.pos.length); for (let i = 0; i < c.length; i += 3) c.set(COLORS.body, i); return c; })();
      this._free(this.buf.mesh);
      this.buf.mesh = this._vao(this.mesh, [['aPos', model.pos, 3], ['aNor', normals(model.pos), 3], ['aCol', col, 3]]);
      // Show the part of the slice around the car (the full tunnel is much taller and longer).
      let minX = Infinity, maxX = -Infinity, maxY = 0;
      for (let i = 0; i < model.pos.length; i += 3) { minX = Math.min(minX, model.pos[i]); maxX = Math.max(maxX, model.pos[i]); maxY = Math.max(maxY, model.pos[i + 1]); }
      const z = model.sliceZ, T = tunnel;
      const x0 = Math.max(T.x0, minX - 0.35 * span), x1 = Math.min(T.x1, maxX + 0.8 * span);
      const y0 = T.y0, y1 = Math.min(T.y1, Math.max(1.2, maxY * 2.6));
      const u = (x) => (x - T.x0) / (T.x1 - T.x0), v = (y) => (T.y1 - y) / (T.y1 - T.y0);
      this._free(this.buf.plane);
      this.buf.plane = this._vao(this.plane, [
        ['aPos', Float32Array.from([x0, y0, z, x1, y0, z, x1, y1, z, x0, y0, z, x1, y1, z, x0, y1, z]), 3],
        ['aUV', Float32Array.from([u(x0), v(y0), u(x1), v(y0), u(x1), v(y1), u(x0), v(y0), u(x1), v(y1), u(x0), v(y1)]), 2]]);
      this.uvBox = [u(x0), u(x1), v(y1), v(y0)];
      const g = 40;
      this._free(this.buf.ground);
      this.buf.ground = this._vao(this.ground, [['aPos', Float32Array.from([x0 - g, -0.001, -g, x1 + g, -0.001, -g, x1 + g, -0.001, g, x0 - g, -0.001, -g, x1 + g, -0.001, g, x0 - g, -0.001, g]), 3]]);
      const camKey = `${span.toFixed(2)}-${minX.toFixed(1)}`;
      if (this._camKey !== camKey) {
        this._camKey = camKey;
        const len = maxX - minX;
        this.cam = { yaw: -0.55, pitch: 0.24, dist: Math.max(3, len * 1.05 + 1.4), target: [(minX + maxX) / 2, Math.min(0.6, maxY * 0.45), 0] };
        this._defaultCam = { ...this.cam, target: this.cam.target.slice() };
      }
    }

    /** Paint the flow picture (field + smoke + streamlines) onto the slice. */
    updateTexture(field, trails, lines, nx, ny) {
      const c = this.texCanvas, ctx = this.texCtx, w = nx * 2, h = ny * 2;
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      ctx.clearRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(field, 0, 0, w, h);
      if (trails) ctx.drawImage(trails, 0, 0, trails.width, trails.width * ny / nx, 0, 0, w, h);
      if (lines) {
        ctx.strokeStyle = 'rgba(255,255,255,.6)'; ctx.lineWidth = 1.2; ctx.beginPath();
        for (const ln of lines) for (let j = 0; j < ln.length; j += 2) { if (j) ctx.lineTo(ln[j] * 2, ln[j + 1] * 2); else ctx.moveTo(ln[0] * 2, ln[1] * 2); }
        ctx.stroke();
      }
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    }

    render() {
      const gl = this.gl, cv = this.canvas;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(cv.clientWidth * dpr)), h = Math.max(1, Math.round(cv.clientHeight * dpr));
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
      if (!this.buf.mesh) return;
      const { yaw, pitch, dist, target } = this.cam;
      const eye = [target[0] + dist * Math.cos(pitch) * Math.sin(yaw), target[1] + dist * Math.sin(pitch), target[2] + dist * Math.cos(pitch) * Math.cos(yaw)];
      const vp = mul(perspective(0.75, w / h, 0.05, 400), lookAt(eye, target, [0, 1, 0]));
      gl.viewport(0, 0, w, h);
      gl.clearColor(0.028, 0.035, 0.047, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      const draw = (prog, v, set) => { gl.useProgram(prog.p); set(prog.u); gl.bindVertexArray(v.vao); gl.drawArrays(gl.TRIANGLES, 0, v.count); };
      draw(this.ground, this.buf.ground, (u) => { gl.uniformMatrix4fv(u.uVP, false, vp); gl.uniform3fv(u.uEye, eye); });
      draw(this.mesh, this.buf.mesh, (u) => { gl.uniformMatrix4fv(u.uVP, false, vp); gl.uniform3fv(u.uEye, eye); });
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tex);
      draw(this.plane, this.buf.plane, (u) => { gl.uniformMatrix4fv(u.uVP, false, vp); gl.uniform1i(u.uTex, 0); gl.uniform4fv(u.uBox, this.uvBox); });
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    }

    resetCamera() { if (this._defaultCam) this.cam = { ...this._defaultCam, target: this._defaultCam.target.slice() }; }

    _bindInput() {
      const cv = this.canvas, pts = new Map();
      let pinch = 0;
      cv.addEventListener('pointerdown', (e) => { cv.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); });
      const end = (e) => { pts.delete(e.pointerId); pinch = 0; };
      cv.addEventListener('pointerup', end);
      cv.addEventListener('pointercancel', end);
      cv.addEventListener('pointermove', (e) => {
        if (!pts.has(e.pointerId)) return;
        const [px, py] = pts.get(e.pointerId);
        pts.set(e.pointerId, [e.clientX, e.clientY]);
        if (pts.size === 1) {
          this.cam.yaw -= (e.clientX - px) * 0.008;
          this.cam.pitch = Math.max(0.03, Math.min(1.45, this.cam.pitch + (e.clientY - py) * 0.006));
        } else if (pts.size === 2) {
          const [a, b] = [...pts.values()];
          const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
          if (pinch) this.zoom(pinch / d);
          pinch = d;
        }
      });
      cv.addEventListener('wheel', (e) => { e.preventDefault(); this.zoom(Math.exp(e.deltaY * 0.0012)); }, { passive: false });
      cv.addEventListener('dblclick', () => this.resetCamera());
    }
    zoom(f) { this.cam.dist = Math.max(1.5, Math.min(60, this.cam.dist * f)); }

    destroy() {
      const ext = this.gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
      this.canvas.remove();
    }
  }

  View3D.extrude = extrude;
  root.View3D = View3D;
})(typeof window !== 'undefined' ? window : globalThis);
