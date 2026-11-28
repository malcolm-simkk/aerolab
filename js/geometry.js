/*
 * AeroLab — car templates and rasterisation.
 *
 * Every template is drawn in metres, side view, x forward→back, y UP from the road.
 * build(params) returns "primitives":
 *   { part, kind:'poly',   pts:[[x,y],...] }
 *   { part, kind:'circle', cx, cy, r }
 *   { part, kind:'stroke', pts:[[x,y],...], w }   // thick line, w = width in metres
 * rasterize() turns them into the solver's cell map (y DOWN, last row = road).
 */
(function (root) {
  'use strict';

  const PART = { BODY: 2, WHEEL: 3, FWING: 4, RWING: 5, DRAWN: 6, LEADER: 7 };
  const PART_NAMES = { 2: 'Body', 3: 'Wheels', 4: 'Front wing', 5: 'Rear wing', 6: 'Your drawing', 7: 'Car ahead' };

  // Fraction of the tunnel width the model occupies, and where it starts.
  const MODEL_FRACTION = 0.42;
  const MODEL_START = 0.2;
  const LEAD_START = 0.05; // where the car ahead starts in dirty-air mode
  const WAKE_ROOM = 0.38; // tunnel left behind the measured car (fraction of the base width)

  // ---------- shape helpers ----------
  function nacaPoints(code, chord, n = 20) {
    const m = +code[0] / 100, p = +code[1] / 10, t = +code.slice(2) / 100;
    const up = [], lo = [];
    for (let k = 0; k <= n; k++) {
      const x = (1 - Math.cos(Math.PI * k / n)) / 2;
      const yt = 5 * t * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
      let yc = 0, dy = 0;
      if (m > 0) {
        if (x < p) { yc = m / (p * p) * (2 * p * x - x * x); dy = 2 * m / (p * p) * (p - x); }
        else { yc = m / ((1 - p) ** 2) * ((1 - 2 * p) + 2 * p * x - x * x); dy = 2 * m / ((1 - p) ** 2) * (p - x); }
      }
      const th = Math.atan(dy);
      up.push([(x - yt * Math.sin(th)) * chord, (yc + yt * Math.cos(th)) * chord]);
      lo.push([(x + yt * Math.sin(th)) * chord, (yc - yt * Math.cos(th)) * chord]);
    }
    return up.concat(lo.reverse().slice(1, -1));
  }

  /**
   * A wing section. inverted = race-car wing (pushes down). Positive angle always
   * means "more load": trailing edge up for inverted wings, leading edge up otherwise.
   * pivot = fraction of chord the section rotates about.
   */
  function wing(le, chord, deg, code, inverted, pivot = 0) {
    let pts = nacaPoints(code, chord);
    if (inverted) pts = pts.map(([x, y]) => [x, -y]);
    const a = (inverted ? deg : -deg) * Math.PI / 180;
    const c = Math.cos(a), s = Math.sin(a);
    const px = pivot * chord;
    const rot = ([x, y]) => [le[0] + px + (x - px) * c - y * s, le[1] + (x - px) * s + y * c];
    return {
      poly: pts.map(rot),
      chordLine: [rot([0, 0]), rot([chord, 0])],
      te: rot([chord, 0]),
    };
  }

  const shift = (pts, dy) => pts.map(([x, y]) => [x, y + dy]);
  const poly = (part, pts) => ({ part, kind: 'poly', pts });
  const stroke = (part, pts, w) => ({ part, kind: 'stroke', pts, w });
  const circle = (part, cx, cy, r) => ({ part, kind: 'circle', cx, cy, r });
  // Wheels sit beside the body in real life, so in a 2D side view they would wall off
  // the underbody. They are drawn, but air flows "past" them (visualOnly).
  // Wing pylons/struts are thin in reality but would be a full-width wall in 2D: drawn only.
  const pylon = (part, pts) => ({ part, kind: 'stroke', pts, w: 0.04, visualOnly: true });
  const wheel = (cx, r) => ({ part: PART.WHEEL, kind: 'circle', cx, cy: r, r, visualOnly: true });

  function wingPrims(part, w) {
    // the polygon, plus a stroke along the chord so thin sections never break up on a coarse grid
    return [poly(part, w.poly), stroke(part, w.chordLine, 0)];
  }

  // ---------- body outlines (bottom of body at y = 0, ride height added later) ----------
  const F1_BODY = [[0.56, 0.36], [0.59, 0.43], [0.85, 0.47], [1.30, 0.50], [1.75, 0.54], [2.10, 0.60],
    [2.20, 0.68], [2.55, 0.71], [2.80, 0.76], [3.25, 0.72], [4.30, 0.54], [4.85, 0.43], [5.10, 0.36],
    [5.12, 0.30], [4.95, 0.28], [4.20, 0.05], [3.00, 0.0], [2.20, 0.01], [1.65, 0.08], [1.35, 0.26], [0.80, 0.34]];

  const SUPERCAR_BODY = [[0.0, 0.12], [0.03, 0.30], [0.25, 0.40], [0.95, 0.55], [1.55, 0.62], [2.05, 0.98],
    [2.35, 1.07], [2.85, 1.07], [3.35, 0.95], [3.95, 0.80], [4.45, 0.78], [4.60, 0.62], [4.58, 0.32],
    [4.45, 0.22], [3.85, 0.0], [0.55, 0.0], [0.15, 0.04]];

  const ROAD_BODY = [[0.0, 0.15], [0.02, 0.42], [0.25, 0.58], [1.15, 0.72], [1.70, 0.80], [2.35, 1.22],
    [2.65, 1.30], [3.25, 1.29], [4.05, 0.98], [4.55, 0.90], [4.70, 0.75], [4.68, 0.30], [4.50, 0.12],
    [4.20, 0.0], [0.50, 0.0], [0.12, 0.05]];

  /** F1 outline with an adjustable nose height and diffuser angle. */
  function f1Body(noseDy, diffDeg) {
    const exitY = 0.05 + 0.75 * Math.tan(diffDeg * Math.PI / 180);
    return F1_BODY.map(([x, y]) => {
      if (x < 1.65) return [x, y + noseDy * Math.min(1, (1.65 - x) / 1.0)];
      if (x === 4.95 && y === 0.28) return [x, exitY];
      if (x === 5.12 && y === 0.30) return [x, Math.max(0.30, exitY + 0.03)];
      return [x, y];
    });
  }

  function supercarBody(diffDeg) {
    const exitY = 0.6 * Math.tan(diffDeg * Math.PI / 180);
    return SUPERCAR_BODY.map(([x, y]) => {
      if (x === 4.45 && y === 0.22) return [x, exitY];
      if (x === 4.58 && y === 0.32) return [x, Math.max(0.32, exitY + 0.08)];
      return [x, y];
    });
  }

  // Road car rear shapes (the same three families the DrivAerNet++ dataset uses).
  const ROAD_BODIES = {
    fastback: { pts: ROAD_BODY, lip: [4.50, 0.90] },
    notchback: {
      pts: [[0.0, 0.15], [0.02, 0.42], [0.25, 0.58], [1.15, 0.72], [1.70, 0.80], [2.35, 1.22], [2.65, 1.30],
        [3.25, 1.29], [3.80, 1.00], [4.55, 0.94], [4.70, 0.78], [4.68, 0.30], [4.50, 0.12], [4.20, 0.0], [0.50, 0.0], [0.12, 0.05]],
      lip: [4.52, 0.95],
    },
    estate: {
      pts: [[0.0, 0.15], [0.02, 0.42], [0.25, 0.58], [1.15, 0.72], [1.70, 0.80], [2.35, 1.22], [2.65, 1.30],
        [4.40, 1.27], [4.62, 1.16], [4.70, 0.75], [4.68, 0.30], [4.50, 0.12], [4.20, 0.0], [0.50, 0.0], [0.12, 0.05]],
      lip: [4.40, 1.28],
    },
  };

  function ahmedBody(slantDeg) {
    const L = 1.044, H = 0.288, r = 0.1, sl = 0.222;
    const a = slantDeg * Math.PI / 180;
    const pts = [];
    // rounded front: quarter circles top and bottom
    for (let k = 0; k <= 6; k++) { const t = Math.PI / 2 + (k / 6) * Math.PI / 2; pts.push([r + r * Math.cos(t), H - r + r * Math.sin(t)]); }
    for (let k = 0; k <= 6; k++) { const t = Math.PI + (k / 6) * Math.PI / 2; pts.push([r + r * Math.cos(t), r + r * Math.sin(t)]); }
    pts.push([L, 0]);
    pts.push([L, H - sl * Math.sin(a)]);
    pts.push([L - sl * Math.cos(a), H]);
    return pts;
  }

  // ---------- templates ----------
  const C = {
    rideHeight: (min, max) => ({ key: 'rideHeight', label: 'Ride height', type: 'range', min, max, step: 5, unit: 'mm' }),
    wheels: { key: 'wheels', label: 'Show wheels', type: 'toggle', hint: 'Drawn only: in a 2D side view they would block the underbody' },
  };

  const TEMPLATES = {
    f1: {
      name: 'F1 car', group: 'Cars', span: 5.6, width: 2.0,
      controls: [C.rideHeight(20, 200),
        { key: 'noseHeight', label: 'Nose height', type: 'range', min: -60, max: 80, step: 10, unit: 'mm' },
        { key: 'frontWing', label: 'Front wing angle', type: 'range', min: 0, max: 20, step: 1, unit: '°' },
        { key: 'frontFlap', label: 'Front flap angle', type: 'range', min: 4, max: 24, step: 1, unit: '°', hint: 'Extra angle of the front flap on top of the main plane' },
        { key: 'rearWing', label: 'Rear wing angle', type: 'range', min: 0, max: 30, step: 1, unit: '°' },
        { key: 'rearFlap', label: 'Rear flap angle', type: 'range', min: 10, max: 35, step: 1, unit: '°', hint: 'Extra angle of the rear flap; DRS flattens it' },
        { key: 'drs', label: 'DRS open', type: 'toggle' },
        { key: 'beamWing', label: 'Beam wing', type: 'toggle', hint: 'Small lower rear wing that helps the diffuser' },
        { key: 'diffuser', label: 'Diffuser angle', type: 'range', min: 0, max: 20, step: 1, unit: '°' }, C.wheels],
      defaults: { rideHeight: 50, noseHeight: 0, frontWing: 10, frontFlap: 12, rearWing: 14, rearFlap: 22, drs: false, beamWing: false, diffuser: 17, wheels: true },
      presets: {
        'Monaco · max downforce': { rideHeight: 40, frontWing: 18, frontFlap: 18, rearWing: 28, rearFlap: 28, drs: false, beamWing: true },
        'Monza · low drag': { rideHeight: 50, frontWing: 4, frontFlap: 8, rearWing: 3, rearFlap: 12, drs: false, beamWing: false },
      },
      build(p) {
        const rh = p.rideHeight / 1000;
        const out = [];
        const fw = wing([-0.30, 0.10 + rh], 0.50, p.frontWing, '6412', true);
        const ff = wing([fw.te[0] - 0.05, fw.te[1] + 0.04], 0.24, p.frontWing + p.frontFlap, '4412', true);
        out.push(...wingPrims(PART.FWING, fw), ...wingPrims(PART.FWING, ff));
        const rw = wing([5.12, 0.84 + rh], 0.36, p.rearWing, '6412', true);
        const flapAngle = p.drs ? p.rearWing + 2 : p.rearWing + p.rearFlap;
        const rf = wing([rw.te[0] - 0.04, rw.te[1] + (p.drs ? 0.11 : 0.05)], 0.22, flapAngle, '4412', true);
        out.push(...wingPrims(PART.RWING, rw), ...wingPrims(PART.RWING, rf));
        if (p.beamWing) out.push(...wingPrims(PART.RWING, wing([5.22, 0.46 + rh], 0.24, 8, '6412', true)));
        out.push(pylon(PART.RWING, [[5.08, 0.30 + rh], [5.22, 0.84 + rh]]));
        out.push(poly(PART.BODY, shift(f1Body(p.noseHeight / 1000, p.diffuser), rh)));
        if (p.wheels) out.push(wheel(0.95, 0.36), wheel(4.55, 0.36));
        return out;
      },
    },
    supercar: {
      name: 'Supercar', group: 'Cars', span: 4.6, width: 2.0,
      controls: [C.rideHeight(60, 200),
        { key: 'wing', label: 'Rear wing', type: 'toggle' },
        { key: 'rearWing', label: 'Rear wing angle', type: 'range', min: -5, max: 25, step: 1, unit: '°' },
        { key: 'wingHeight', label: 'Wing height above deck', type: 'range', min: 150, max: 450, step: 10, unit: 'mm' },
        { key: 'diffuser', label: 'Diffuser angle', type: 'range', min: 0, max: 25, step: 1, unit: '°' },
        { key: 'splitter', label: 'Front splitter', type: 'range', min: 0, max: 150, step: 10, unit: 'mm', hint: 'How far a flat plate sticks out under the nose' }, C.wheels],
      defaults: { rideHeight: 110, wing: true, rearWing: 8, wingHeight: 320, diffuser: 20, splitter: 0, wheels: true },
      build(p) {
        const rh = p.rideHeight / 1000;
        const out = [];
        if (p.wing) {
          const wy = 0.80 + p.wingHeight / 1000;
          out.push(...wingPrims(PART.RWING, wing([3.95, wy + rh], 0.44, p.rearWing, '6412', true, 0.3)));
          out.push(pylon(PART.RWING, [[4.12, 0.80 + rh], [4.14, wy - 0.02 + rh]]));
        }
        out.push(poly(PART.BODY, shift(supercarBody(p.diffuser), rh)));
        if (p.splitter > 0) out.push(stroke(PART.BODY, [[0.12 - p.splitter / 1000, 0.05 + rh], [0.6, 0.05 + rh]], 0.03));
        if (p.wheels) out.push(wheel(1.15, 0.34), wheel(3.75, 0.34));
        return out;
      },
    },
    road: {
      name: 'Road car', group: 'Cars', span: 4.7, width: 1.85,
      controls: [
        { key: 'shape', label: 'Rear shape', type: 'choice', options: [['fastback', 'Fastback'], ['notchback', 'Notchback'], ['estate', 'Estate']] },
        C.rideHeight(80, 250),
        { key: 'spoiler', label: 'Spoiler angle', type: 'range', min: 0, max: 30, step: 1, unit: '°' }, C.wheels],
      defaults: { shape: 'fastback', rideHeight: 150, spoiler: 8, wheels: true },
      build(p) {
        const rh = p.rideHeight / 1000;
        const body = ROAD_BODIES[p.shape] || ROAD_BODIES.fastback;
        const a = p.spoiler * Math.PI / 180;
        const lip = [body.lip[0], body.lip[1] + rh];
        return [
          // attached to the boot lid / roof, so it counts as body (touching parts can't be split cleanly)
          stroke(PART.BODY, [lip, [lip[0] + 0.28 * Math.cos(a), lip[1] + 0.28 * Math.sin(a)]], 0.05),
          poly(PART.BODY, shift(body.pts, rh)),
          ...(p.wheels ? [wheel(1.0, 0.33), wheel(3.75, 0.33)] : []),
        ];
      },
    },
    ahmed: {
      name: 'Ahmed body', group: 'Reference shapes', span: 1.044, width: 0.389,
      controls: [C.rideHeight(20, 150),
        { key: 'slant', label: 'Rear slant angle', type: 'range', min: 0, max: 40, step: 1, unit: '°' }],
      defaults: { rideHeight: 50, slant: 25 },
      build(p) { return [poly(PART.BODY, shift(ahmedBody(p.slant), p.rideHeight / 1000))]; },
    },
    cylinder: {
      name: 'Cylinder', group: 'Reference shapes', span: 3.0, width: 1.0, partNames: { 2: 'Cylinder' },
      controls: [{ key: 'diameter', label: 'Diameter', type: 'range', min: 200, max: 900, step: 50, unit: 'mm' }],
      defaults: { diameter: 600 },
      build(p) { return [circle(PART.BODY, 0.8, 1.3, p.diameter / 2000)]; },
    },
    airfoil: {
      name: 'Airfoil NACA 4412', group: 'Reference shapes', span: 3.0, width: 1.0, liftMode: true,
      partNames: { 2: 'Airfoil' },
      controls: [{ key: 'aoa', label: 'Angle of attack', type: 'range', min: -5, max: 20, step: 1, unit: '°' }],
      defaults: { aoa: 6 },
      build(p) { return wingPrims(PART.BODY, wing([0.3, 1.35], 1.5, p.aoa, '4412', false, 0.25)); },
    },
  };

  // Every car can follow an identical car ahead (dirty air / slipstream).
  for (const t of Object.values(TEMPLATES)) {
    if (t.group !== 'Cars') continue;
    t.controls.push(
      { key: 'carAhead', label: 'Car ahead (dirty air)', type: 'toggle', hint: 'An identical car in front: your car drives in its wake' },
      { key: 'gap', label: 'Gap to car ahead', type: 'range', min: 0.25, max: 0.9, step: 0.05, unit: 'car lengths' });
    Object.assign(t.defaults, { carAhead: false, gap: 0.5 });
  }

  // ---------- rasterisation ----------
  /**
   * Metres per cell and x offset (cells) for a template. `base` is the grid width of a
   * solo run; with a car ahead (`lead` = gap in car lengths) the grid grows longer so the
   * measured car keeps exactly the same cells per metre as when it runs alone.
   */
  function placement(tpl, base, ny, lead = null, span = tpl.span) {
    const s = span / (MODEL_FRACTION * base);
    const solo = lead == null;
    const x0 = (solo ? MODEL_START : LEAD_START + (1 + lead) * MODEL_FRACTION) * base;
    const nx = solo ? base : Math.round(x0 + (MODEL_FRACTION + WAKE_ROOM) * base);
    return {
      s, x0, nx, ny, lead, span, leadShift: solo ? 0 : (1 + lead) * span,
      toCell: (xm, ym) => [x0 + xm / s, (ny - 1) - ym / s],
      toMetres: (cx, cy) => [(cx - x0) * s, ((ny - 1) - cy) * s],
    };
  }

  function shiftPrim(pr, dx, part) {
    const out = { ...pr, part, orig: pr.part }; // orig = what it was (wheel, wing…) for drawing
    if (pr.pts) out.pts = pr.pts.map(([x, y]) => [x + dx, y]);
    if (pr.loops) out.loops = pr.loops.map((l) => l.map(([x, y]) => [x + dx, y]));
    if (pr.data) { out.data = Float32Array.from(pr.data); for (let i = 0; i < out.data.length; i += 2) out.data[i] += dx; }
    if (pr.cx != null) out.cx = pr.cx + dx;
    return out;
  }

  /** Placement + primitives for a setup, including the car ahead when dirty air is on. */
  function scene(tpl, params, base, ny) {
    const lead = params.carAhead ? params.gap : null;
    const pl = placement(tpl, base, ny, lead, tpl.spanOf ? tpl.spanOf(params) : tpl.span);
    let prims = tpl.build(params);
    if (lead != null) prims = prims.concat(prims.map((pr) => shiftPrim(pr, -pl.leadShift, PART.LEADER)));
    return { pl, prims };
  }

  function inPoly(px, py, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  function segDist2(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const L = dx * dx + dy * dy;
    let t = L > 0 ? ((px - ax) * dx + (py - ay) * dy) / L : 0;
    t = Math.max(0, Math.min(1, t));
    const qx = ax + t * dx - px, qy = ay + t * dy - py;
    return qx * qx + qy * qy;
  }

  /**
   * @returns {{cells:Uint8Array, bbox:{x0:number,x1:number,y0:number,y1:number}|null}}
   */
  function rasterize(prims, pl) {
    const { nx, ny, s } = pl;
    const cells = new Uint8Array(nx * ny);
    for (let x = 0; x < nx; x++) cells[(ny - 1) * nx + x] = 1;
    const mark = (x, y, part) => {
      if (x < 0 || y < 0 || x >= nx || y >= ny - 1) return;
      const i = y * nx + x;
      if (cells[i] === 0) cells[i] = part;
    };
    const box = (pts, pad) => {
      let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity;
      for (const [x, y] of pts) { a = Math.min(a, x); b = Math.max(b, x); c = Math.min(c, y); d = Math.max(d, y); }
      return [Math.floor(a - pad), Math.ceil(b + pad), Math.floor(c - pad), Math.ceil(d + pad)];
    };

    for (const pr of prims) {
      if (pr.visualOnly) continue;
      if (pr.kind === 'poly') {
        const pts = pr.pts.map(([x, y]) => pl.toCell(x, y));
        const [xa, xb, ya, yb] = box(pts, 1);
        for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) {
          if (inPoly(x + 0.5, y + 0.5, pts)) mark(x, y, pr.part);
        }
      } else if (pr.kind === 'circle') {
        const [cx, cy] = pl.toCell(pr.cx, pr.cy);
        const r = pr.r / s;
        for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y++) for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x++) {
          const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
          if (dx * dx + dy * dy <= r * r) mark(x, y, pr.part);
        }
      } else if (pr.kind === 'loops') {
        // many-point outlines (imported models): even-odd scanline fill, one row at a time
        const loops = pr.loops.map((l) => l.map(([x, y]) => pl.toCell(x, y)));
        let ya = Infinity, yb = -Infinity;
        for (const l of loops) for (const [, y] of l) { ya = Math.min(ya, y); yb = Math.max(yb, y); }
        for (let y = Math.max(0, Math.floor(ya)); y <= Math.min(ny - 2, Math.ceil(yb)); y++) {
          const cy = y + 0.5, xs = [];
          for (const l of loops) for (let i = 0, j = l.length - 1; i < l.length; j = i++) {
            const [x1, y1] = l[j], [x2, y2] = l[i];
            if ((y1 > cy) !== (y2 > cy)) xs.push(x1 + (cy - y1) * (x2 - x1) / (y2 - y1));
          }
          xs.sort((a, b) => a - b);
          for (let k = 0; k + 1 < xs.length; k += 2) {
            for (let x = Math.max(0, Math.ceil(xs[k] - 0.5)); x <= Math.min(nx - 1, Math.floor(xs[k + 1] - 0.5)); x++) mark(x, y, pr.part);
          }
        }
      } else if (pr.kind === 'tris') {
        // full side outline of an imported model: union of all projected triangles.
        // A cell centre covered by the outline is inside at least one triangle, however small.
        const d = pr.data;
        for (let t = 0; t < d.length; t += 6) {
          const [ax, ay] = pl.toCell(d[t], d[t + 1]), [bx, by] = pl.toCell(d[t + 2], d[t + 3]), [cx, cy] = pl.toCell(d[t + 4], d[t + 5]);
          const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
          if (Math.abs(area) < 1e-12) continue;
          const sg = area > 0 ? 1 : -1, eps = -1e-9;
          for (let y = Math.max(0, Math.floor(Math.min(ay, by, cy) - 0.5)); y <= Math.min(ny - 2, Math.ceil(Math.max(ay, by, cy))); y++) {
            const py = y + 0.5;
            for (let x = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 0.5)); x <= Math.min(nx - 1, Math.ceil(Math.max(ax, bx, cx))); x++) {
              const px = x + 0.5;
              if (sg * ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) >= eps && sg * ((cx - bx) * (py - by) - (cy - by) * (px - bx)) >= eps &&
                sg * ((ax - cx) * (py - cy) - (ay - cy) * (px - cx)) >= eps) mark(x, y, pr.part);
            }
          }
        }
      } else if (pr.kind === 'stroke') {
        const pts = pr.pts.map(([x, y]) => pl.toCell(x, y));
        const hw = Math.max(pr.w / s / 2, 0.6);
        const [xa, xb, ya, yb] = box(pts, hw + 1);
        for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) {
          for (let k = 0; k < pts.length - 1; k++) {
            if (segDist2(x + 0.5, y + 0.5, pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]) <= hw * hw) { mark(x, y, pr.part); break; }
          }
        }
      }
    }
    // Keep a gap of at least two cells above the road: thinner slots pinch the
    // flow into a jet the solver cannot resolve.
    for (let y = ny - 3; y < ny - 1; y++) for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      if (cells[i] >= 2 && cells[i] !== PART.DRAWN) cells[i] = 0;
    }
    sealPockets(cells, nx, ny);
    return { cells, bbox: bodyBox(cells, nx, ny) };
  }

  /**
   * Air that can't be reached from the inlet (sealed under a floor, inside a
   * drawing) has nowhere to go in 2D and makes the solver blow up: fill it in.
   */
  function sealPockets(cells, nx, ny) {
    const seen = new Uint8Array(nx * ny);
    const stack = [];
    for (let y = 0; y < ny - 1; y++) if (cells[y * nx] === 0) { seen[y * nx] = 1; stack.push(y * nx); }
    while (stack.length) {
      const i = stack.pop(), x = i % nx;
      const nb = [x > 0 ? i - 1 : -1, x < nx - 1 ? i + 1 : -1, i - nx, i + nx];
      for (const j of nb) {
        if (j < 0 || j >= nx * ny || seen[j] || cells[j] !== 0) continue;
        seen[j] = 1; stack.push(j);
      }
    }
    for (let i = 0; i < nx * ny; i++) if (cells[i] === 0 && !seen[i]) cells[i] = PART.BODY;
  }

  /** Bounding box of the measured car's cells (the car ahead is left out). */
  function bodyBox(cells, nx, ny) {
    let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1;
    for (let y = 0; y < ny - 1; y++) for (let x = 0; x < nx; x++) {
      const c = cells[y * nx + x];
      if (c >= 2 && c !== PART.LEADER) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    }
    return x1 < 0 ? null : { x0, x1, y0, y1 };
  }

  const Geometry = { PART, PART_NAMES, TEMPLATES, placement, scene, rasterize, sealPockets, bodyBox, nacaPoints, wing };
  if (typeof module !== 'undefined' && module.exports) module.exports = Geometry;
  else root.Geometry = Geometry;
})(typeof window !== 'undefined' ? window : globalThis);
