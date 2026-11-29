/*
 * AeroLab — 3D view (WebGL2, no libraries).
 *
 * Shows the car in 3D with the airflow around it. Two kinds of flow picture:
 *   - 2D mode: the 2D solver's picture painted on the plane it simulates (a slice of the car);
 *   - 3D tunnel mode: a Flow3D attached with attachFlow() draws slices and smoke straight
 *     from the 3D solver's textures (same WebGL context, so this.gl is shared with it).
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

  const { extrude, normals } = root.Voxel;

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
      this.flow = null;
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
      const col = model.col || (() => { const c = new Float32Array(model.pos.length); for (let i = 0; i < c.length; i += 3) c.set(root.Voxel.COLORS.body, i); return c; })();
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
      const dpr = this.lowRes ? 1 : Math.min(2, window.devicePixelRatio || 1);   // low power: no high-DPI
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
      if (this.flow) this.flow.draw(vp, eye);
      else if (this.buf.plane) {
        gl.depthMask(false);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tex);
        draw(this.plane, this.buf.plane, (u) => { gl.uniformMatrix4fv(u.uVP, false, vp); gl.uniform1i(u.uTex, 0); gl.uniform4fv(u.uBox, this.uvBox); });
        gl.depthMask(true);
      }
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    }

    /** Show a 3D flow (Flow3D) instead of the 2D slice; pass null to go back. */
    attachFlow(flow) { this.flow = flow; }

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
