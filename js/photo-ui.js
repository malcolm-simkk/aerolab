/*
 * AeroLab — the "Build from pictures" window. Uses Photo3D (photo3d.js) for the work.
 * PhotoUI.init({ useMesh, toast }) once; it adds a button to the Model section.
 */
(function (root) {
  'use strict';
  const P = root.Photo3D;
  const MAX = 720;   // pictures are worked on at most this many pixels across

  const KEYWORDS = [
    ['left', /left|side|profile|lhs/], ['right', /right|rhs/], ['front', /front|nose/], ['rear', /rear|back|tail/],
    ['top', /top|above|plan|roof/], ['bottom', /bottom|under|below|floor/],
  ];

  function init({ useMesh, toast }) {
    const slots = {};
    let method = 'auto', tol = 0.14, lastBuilt = null, buildController = null, pendingPictures = 0;

    const dlg = document.createElement('dialog');
    dlg.className = 'photos';
    dlg.setAttribute('aria-labelledby', 'phTitle');
    dlg.innerHTML = `
      <div class="ph-head">
        <h3 id="phTitle">Build a 3D model from pictures</h3>
        <button class="btn small" type="button" data-close>Close</button>
      </div>
      <p class="hint">Add pictures of the car from at least two sides. The side plus the top and front works well; all six is best. Blueprints (plain drawings) give the most accurate shape; photos of a real car work too. Drag a rectangle on a loaded preview to keep one view; leave a little background around the car. Load the same blueprint sheet into several slots and crop each separately. You can also drop several pictures at once if their names say which side they show.</p>
      <fieldset id="phInputs" style="border:0;padding:0;margin:0;min-width:0">
      <div class="ph-grid">${P.VIEWS.map((v) => `
        <div class="ph-slot" data-view="${v}">
          <div class="ph-top"><b>${P.VIEW_NAMES[v]}</b><span class="ph-tip">${{ left: 'nose on the left', right: 'nose on the right', top: 'nose on the left', bottom: 'nose on the left', front: '', rear: '' }[v]}</span></div>
          <button class="ph-pic" type="button" aria-label="Choose the ${P.VIEW_NAMES[v].toLowerCase()} picture"><canvas width="240" height="135"></canvas><span class="ph-empty">+ Add picture</span></button>
          <input type="file" accept="image/*" hidden>
          <div class="ph-st" aria-live="polite"></div>
          <div class="ph-acts"><button class="btn small" type="button" data-replace disabled>Replace</button><button class="btn small" type="button" data-reset-crop disabled>Reset crop</button><button class="btn small" type="button" data-flip disabled>Flip</button><button class="btn small" type="button" data-remove disabled>Remove</button></div>
        </div>`).join('')}
      </div>
      <div class="ph-opts">
        <div class="ctl">
          <div class="row"><span>Cut the car out with</span></div>
          <div class="seg" style="--n:3" role="group" aria-label="Cutout method" id="phMethod">
            <button data-m="auto" aria-pressed="true" title="Plain cutout when the background is plain, AI when it is busy">Auto</button>
            <button data-m="plain" aria-pressed="false" title="Background colour flood fill: blueprints, a toy car on paper">Plain background</button>
            <button data-m="ai" aria-pressed="false" title="AI finds the car in a busy photo (downloads about 3 MB once)">AI</button>
          </div>
        </div>
        <div class="ctl">
          <div class="row"><label for="phTol">Background tolerance</label><output id="phTolOut">14%</output></div>
          <input type="range" id="phTol" min="4" max="40" step="1" value="14">
        </div>
        <div class="ctl">
          <div class="row"><label for="phLen">Car length (m)</label><output id="phDims"></output></div>
          <input type="number" id="phLen" min="0.1" max="30" step="0.05" value="4.5" class="ph-num">
          <div class="hint">Road car ≈ 4.5 m, hatchback ≈ 4.0 m, F1 ≈ 5.6 m. The width and height come from the pictures.</div>
        </div>
      </div>
      </fieldset>
      <div id="phProgress" hidden><progress id="phProgressBar" max="3" value="0" aria-label="Model build progress"></progress><span id="phProgressText" role="status" aria-live="polite"></span></div>
      <div class="ph-foot">
        <span class="hint" id="phMsg"></span>
        <button class="btn" type="button" id="phSave" disabled title="Download the last built model as binary STL, in metres">Save as STL</button>
        <button class="btn primary" type="button" id="phBuild" disabled>Build and test in the tunnel</button>
      </div>`;
    document.body.appendChild(dlg);
    const $ = (sel) => dlg.querySelector(sel);

    // ---------- slots ----------
    for (const el of dlg.querySelectorAll('.ph-slot')) {
      const view = el.dataset.view, input = el.querySelector('input');
      slots[view] = { el, view, flip: false, revision: 0, loadId: 0, canvas: el.querySelector('canvas') };
      el.querySelector('.ph-pic').addEventListener('click', () => { if (!slots[view].img) input.click(); });
      el.querySelector('[data-replace]').addEventListener('click', () => input.click());
      el.querySelector('[data-reset-crop]').addEventListener('click', () => {
        slots[view].crop = null; updateImage(view); cut(view);
      });
      enableCrop(view);
      input.addEventListener('change', () => { if (input.files[0]) load(view, input.files[0]); input.value = ''; });
      el.querySelector('[data-flip]').addEventListener('click', () => { slots[view].flip = !slots[view].flip; draw(view); refresh(); });
      el.querySelector('[data-remove]').addEventListener('click', () => { const sl = slots[view]; sl.revision++; sl.loadId++; sl.original?.close?.(); Object.assign(sl, { original: null, crop: null, drag: null, img: null, mask: null, how: null, busy: false }); draw(view); status(view, ''); refresh(); });
      el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('drop'); });
      el.addEventListener('dragleave', () => el.classList.remove('drop'));
      el.addEventListener('drop', (e) => {
        e.preventDefault(); e.stopPropagation(); el.classList.remove('drop');
        if (buildController) return;
        const f = [...e.dataTransfer.files].find((x) => x.type.startsWith('image/'));
        if (f) load(view, f);
      });
    }
    // several pictures dropped on the window: sort them by name, or fill the empty slots in order
    dlg.addEventListener('dragover', (e) => e.preventDefault());
    dlg.addEventListener('drop', (e) => {
      e.preventDefault();
      if (buildController) return;
      const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
      const free = P.VIEWS.filter((v) => !slots[v].img);
      for (const f of files) {
        const name = f.name.toLowerCase();
        const hit = KEYWORDS.find(([v, re]) => re.test(name) && free.includes(v));
        const v = hit ? hit[0] : free[0];
        if (!v) break;
        free.splice(free.indexOf(v), 1);
        load(v, f);
      }
    });

    const status = (view, text, bad) => { const s = slots[view].el.querySelector('.ph-st'); s.textContent = text; s.classList.toggle('bad', !!bad); };

    async function load(view, file) {
      const sl = slots[view], loadId = ++sl.loadId;
      status(view, 'Reading…');
      pendingPictures++; refresh();
      try {
        const bmp = await createImageBitmap(file);
        if (loadId !== sl.loadId) { bmp.close(); return; }
        sl.original?.close?.();
        sl.original = bmp; sl.crop = null; sl.flip = false; sl.name = file.name;
        updateImage(view);
        await cut(view);
      } catch (err) {
        if (loadId !== sl.loadId) return;
        console.warn(err);
        status(view, 'Could not read that picture.', true);
      } finally { pendingPictures--; refresh(); }
    }

    // Keep the full-resolution source: selecting a small view must not enlarge a
    // previously downsampled sheet. All crop bounds are in original-image pixels.
    function updateImage(view) {
      const sl = slots[view], src = sl.original;
      const r = sl.crop || { x: 0, y: 0, w: src.width, h: src.height };
      const k = Math.min(1, MAX / Math.max(r.w, r.h));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(r.w * k)); c.height = Math.max(1, Math.round(r.h * k));
      c.getContext('2d').drawImage(src, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
      sl.img = c; sl.mask = null; sl.drag = null;
      draw(view);
    }

    function previewRect(sl) {
      const k = Math.min(sl.canvas.width / sl.img.width, sl.canvas.height / sl.img.height);
      const w = sl.img.width * k, h = sl.img.height * k;
      return { x: (sl.canvas.width - w) / 2, y: (sl.canvas.height - h) / 2, w, h };
    }

    function enableCrop(view) {
      const sl = slots[view], cv = sl.canvas;
      const point = (e) => {
        const r = cv.getBoundingClientRect();
        return { x: (e.clientX - r.left) * cv.width / r.width, y: (e.clientY - r.top) * cv.height / r.height };
      };
      const clampPoint = (p, r) => ({ x: Math.max(r.x, Math.min(r.x + r.w, p.x)), y: Math.max(r.y, Math.min(r.y + r.h, p.y)) });
      cv.addEventListener('pointerdown', (e) => {
        if (!sl.img || e.button !== 0 || sl.drag) return;
        const p = point(e), r = previewRect(sl);
        if (p.x < r.x || p.y < r.y || p.x > r.x + r.w || p.y > r.y + r.h) return;
        e.preventDefault();
        sl.drag = { start: p, end: p, id: e.pointerId };
        cv.setPointerCapture(e.pointerId); draw(view);
      });
      cv.addEventListener('pointermove', (e) => {
        if (sl.drag?.id !== e.pointerId) return;
        sl.drag.end = clampPoint(point(e), previewRect(sl)); draw(view);
      });
      cv.addEventListener('pointerup', (e) => {
        if (sl.drag?.id !== e.pointerId) return;
        const { start } = sl.drag, r = previewRect(sl), end = clampPoint(point(e), r);
        sl.drag = null;
        cv.releasePointerCapture(e.pointerId);
        if (Math.abs(end.x - start.x) < 4 || Math.abs(end.y - start.y) < 4) { draw(view); return; }
        let u0 = (Math.min(start.x, end.x) - r.x) / r.w, u1 = (Math.max(start.x, end.x) - r.x) / r.w;
        if (sl.flip) [u0, u1] = [1 - u1, 1 - u0];
        const v0 = (Math.min(start.y, end.y) - r.y) / r.h, v1 = (Math.max(start.y, end.y) - r.y) / r.h;
        const old = sl.crop || { x: 0, y: 0, w: sl.original.width, h: sl.original.height };
        const x = old.x + Math.floor(u0 * old.w), y = old.y + Math.floor(v0 * old.h);
        const x1 = old.x + Math.ceil(u1 * old.w), y1 = old.y + Math.ceil(v1 * old.h);
        sl.crop = { x, y, w: x1 - x, h: y1 - y };
        updateImage(view); cut(view);
      });
      const cancel = () => { sl.drag = null; draw(view); };
      cv.addEventListener('pointercancel', cancel);
      cv.addEventListener('lostpointercapture', cancel);
    }

    /** Cut the car out of one picture with the chosen method. */
    async function cut(view) {
      pendingPictures++; refresh();
      try { await cutPicture(view); } finally { pendingPictures--; refresh(); }
    }

    async function cutPicture(view) {
      const sl = slots[view];
      if (!sl.img) return;
      const img = sl.img, revision = ++sl.revision;
      sl.mask = null; sl.busy = true; draw(view); refresh();
      const data = img.getContext('2d').getImageData(0, 0, img.width, img.height);
      const plain = P.plainCutout(data, tol);
      const several = plain.largeBlobCount > 1 && !sl.crop;
      const cropHint = 'Several shapes found: drag on the preview to pick one';
      let res = method === 'ai' ? null : plain, how = 'plain';
      if (method === 'ai' || (method === 'auto' && res.plainness < 0.6)) {
        status(view, root.__aeroAIReady ? 'AI cutout…' : 'Loading the AI cutout (about 3 MB, first time only)…');
        try {
          const ai = await P.aiCutout(img);
          if (revision !== sl.revision) return;
          root.__aeroAIReady = true;
          res = { mask: fitMask(ai.mask, img.width, img.height) }; how = 'ai';
        } catch (err) {
          if (revision !== sl.revision) return;
          console.warn('AI cutout failed', err);
          if (!res) res = plain;
          status(view, several ? cropHint : 'The AI cutout could not load (offline?). Used the plain cutout instead.', true);
          sl.busy = false; sl.mask = res.mask; sl.how = 'plain'; draw(view); refresh();
          return;
        }
      }
      sl.busy = false; sl.mask = res.mask; sl.how = how;
      const b = P.bbox(sl.mask);
      const share = b ? b.w * b.h / (sl.mask.w * sl.mask.h) : 0;
      if (several) status(view, cropHint, true);
      else if (!b || share < 0.02) status(view, 'No car found. Try another cutout method, or a plainer picture.', true);
      else status(view, `${how === 'ai' ? 'AI cutout' : 'Plain cutout'}${res.plainness !== undefined && how === 'plain' && res.plainness < 0.6 ? ' (busy background: check the outline)' : ''}`);
      draw(view); refresh();
    }

    /** Resample a mask to w × h (the AI may answer at its own resolution). */
    function fitMask(m, w, h) {
      if (m.w === w && m.h === h) return m;
      const o = { w, h, a: new Uint8Array(w * h) };
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) o.a[y * w + x] = m.a[Math.min(m.h - 1, (y * m.h / h) | 0) * m.w + Math.min(m.w - 1, (x * m.w / w) | 0)];
      return o;
    }

    /** Preview: the picture with everything that isn't car dimmed, mirrored if flipped. */
    function draw(view) {
      const sl = slots[view], cv = sl.canvas, ctx = cv.getContext('2d');
      sl.el.classList.toggle('has', !!sl.img);
      sl.el.querySelector('[data-replace]').disabled = !sl.img;
      sl.el.querySelector('[data-reset-crop]').disabled = !sl.crop;
      sl.el.querySelector('[data-flip]').disabled = !sl.img;
      sl.el.querySelector('[data-remove]').disabled = !sl.img;
      sl.el.querySelector('[data-flip]').setAttribute('aria-pressed', String(!!sl.flip));
      ctx.clearRect(0, 0, cv.width, cv.height);
      if (!sl.img) return;
      const k = Math.min(cv.width / sl.img.width, cv.height / sl.img.height);
      const w = sl.img.width * k, h = sl.img.height * k, x = (cv.width - w) / 2, y = (cv.height - h) / 2;
      const tmp = document.createElement('canvas');
      tmp.width = sl.img.width; tmp.height = sl.img.height;
      const tc = tmp.getContext('2d');
      tc.drawImage(sl.img, 0, 0);
      if (sl.mask) {
        const id = tc.getImageData(0, 0, tmp.width, tmp.height), d = id.data, m = sl.mask;
        for (let i = 0; i < m.w * m.h; i++) if (!m.a[i]) { d[i * 4] = d[i * 4] * 0.25 + 20; d[i * 4 + 1] *= 0.25; d[i * 4 + 2] *= 0.25; }
        tc.putImageData(id, 0, 0);
      }
      ctx.save();
      if (sl.flip) { ctx.translate(cv.width, 0); ctx.scale(-1, 1); }
      ctx.drawImage(tmp, x, y, w, h);
      ctx.restore();
      if (sl.drag) {
        const { start, end } = sl.drag;
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
        ctx.strokeRect(Math.min(start.x, end.x), Math.min(start.y, end.y), Math.abs(end.x - start.x), Math.abs(end.y - start.y));
        ctx.setLineDash([]);
      }
    }

    function chosen() {
      const v = {};
      for (const k of P.VIEWS) if (slots[k].mask && P.bbox(slots[k].mask)) v[k] = { mask: slots[k].mask, flip: slots[k].flip };
      return v;
    }

    function refresh() {
      if (buildController) return;
      const v = chosen(), n = Object.keys(v).length, L = +$('#phLen').value || 4.5;
      let msg = '', dims = '';
      try {
        if (n) {
          const c = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, P.crop(x.mask)]));
          const d = P.sizes(c, L);
          dims = `${d.L.toFixed(2)} × ${d.W.toFixed(2)} × ${d.H.toFixed(2)} m`;
        }
      } catch (err) { msg = err.message; }
      if (!msg && n < 2) msg = n ? 'Add at least one more picture.' : 'Add the pictures to start.';
      $('#phDims').textContent = dims;
      $('#phMsg').textContent = msg;
      const busy = pendingPictures > 0 || P.VIEWS.some((k) => slots[k].busy);
      $('#phBuild').disabled = !!msg || busy;
      if (busy) $('#phMsg').textContent = 'Finishing the picture cutouts…';
      $('#phSave').disabled = !lastBuilt;
    }

    $('#phMethod').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-m]'); if (!b) return;
      method = b.dataset.m;
      for (const x of $('#phMethod').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
      for (const k of P.VIEWS) if (slots[k].img) cut(k);
    });
    let tolTimer;
    $('#phTol').addEventListener('input', (e) => {
      tol = +e.target.value / 100; $('#phTolOut').textContent = `${e.target.value}%`;
      clearTimeout(tolTimer);
      tolTimer = setTimeout(() => { for (const k of P.VIEWS) if (slots[k].img && slots[k].how !== 'ai') cut(k); }, 120);
    });
    $('#phLen').addEventListener('input', refresh);
    $('[data-close]').addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => buildController?.abort());
    dlg.addEventListener('cancel', () => buildController?.abort());

    $('#phBuild').addEventListener('click', async () => {
      if (buildController || pendingPictures) return;
      const controller = new AbortController();
      buildController = controller;
      const btn = $('#phBuild');
      btn.disabled = true; btn.textContent = 'Building…';
      $('#phInputs').disabled = true;
      $('#phMsg').textContent = '';
      $('#phProgress').hidden = false;
      $('#phProgressBar').value = 0;
      $('#phProgressText').textContent = 'Starting model build…';
      let error = '';
      try {
        const out = await P.buildAsync(chosen(), +$('#phLen').value || 4.5, { cells: 140, name: 'Photo model' }, {
          signal: controller.signal,
          onProgress: ({ stage, value }) => {
            if (buildController !== controller) return;
            $('#phProgressBar').value = value;
            $('#phProgressText').textContent = stage;
          },
        });
        if (controller.signal.aborted) return;
        lastBuilt = { name: out.name, tris: out.tris };
        useMesh({ name: out.name, tris: out.tris });
        dlg.close();
        toast('Model built. Reopen Build from pictures to Save as STL.');
      } catch (err) {
        if (err.name !== 'AbortError') error = err.message;
      } finally {
        if (buildController === controller) {
          buildController = null;
          $('#phInputs').disabled = false;
          $('#phProgress').hidden = true;
          btn.textContent = 'Build and test in the tunnel';
          refresh();
          if (error) $('#phMsg').textContent = error;
        }
      }
    });

    $('#phSave').addEventListener('click', () => {
      if (!lastBuilt) return;
      try {
        const blob = new Blob([P.toSTL(lastBuilt.tris)], { type: 'model/stl' });
        const url = URL.createObjectURL(blob), link = document.createElement('a');
        link.href = url; link.download = 'aerolab-photo-model.stl';
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) { toast(`Could not save STL: ${err.message}`); }
    });

    // the button in the Model section
    const btn = document.createElement('button');
    btn.className = 'btn small'; btn.type = 'button'; btn.id = 'btnPhotos';
    btn.textContent = 'Build from pictures';
    btn.addEventListener('click', () => { refresh(); dlg.showModal(); });
    const where = document.querySelector('.import');
    if (where) where.appendChild(btn);

    // for tests and the console: put a picture in a slot from a canvas
    root.AeroPhotos = {
      async setCanvas(view, canvas) { const sl = slots[view]; sl.loadId++; sl.original?.close?.(); sl.original = canvas; sl.crop = null; sl.flip = false; updateImage(view); await cut(view); },
      open: () => { refresh(); dlg.showModal(); },
      build: () => $('#phBuild').click(),
      state: () => Object.fromEntries(P.VIEWS.map((k) => [k, { has: !!slots[k].img, how: slots[k].how || null, status: slots[k].el.querySelector('.ph-st').textContent }])),
    };
  }

  root.PhotoUI = { init };
})(typeof window !== 'undefined' ? window : globalThis);
