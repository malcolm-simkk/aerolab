# AGENTS.md — AeroLab

Instructions for AI coding agents (Codex, Claude Code, Copilot…) working on this repo.
Read this whole file before changing anything.

## What this project is

**AeroLab** is a browser wind tunnel for cars, built by Malcolm Sim (UNIMAS) as a portfolio project.
Users pick a car (F1, supercar, road car) or a reference shape, change its setup (wing angles, ride
height, DRS…) and the wind (speed, angle, crosswind, moving road), and watch live airflow plus drag/downforce numbers.
Three modes: **2D** (side-slice simulation), **3D view** (the same 2D simulation painted on a plane through the 3D car)
and **3D wind** (a full 3D simulation on the graphics card, with slices and smoke).

- Look and feel: a **professional engineering tool** (calm, precise, numbers first), not a game.
- Scope: both **F1/open-wheel** and **road/supercars**.
- Honesty matters: the README and UI state the limits of a 2D simulation and of the coarse 3D grid. Never present either as real-car values.

## Run it

No build step, no dependencies. Plain HTML/CSS/JS loaded with classic `<script>` tags.

```bash
python3 -m http.server 8000     # then open http://localhost:8000
# or just double-click index.html (works from file:// too)
npm test                        # setup codes, model import, 2D physics, then 3D checks (several minutes)
npm run test:quick              # model-import checks only (seconds)
npm run test:3d                 # 3D voxeliser + CPU 3D solver checks (~2 minutes)
```

**Always run `npm test` before you finish a task that touches `js/lbm.js`, `js/geometry.js`, `js/mesh.js`, `js/voxel.js` or `js/lbm3d.js`.** All checks must pass (`npm run test:mesh` alone takes seconds).
**If you change physics in one solver, change its twin the same way** and open the browser check page to confirm they still agree: `lbm.js` ↔ `lbm-gpu.js` (`tests/gpu-check.html`), `lbm3d.js` ↔ `lbm3d-gpu.js` (`tests/gpu3d-check.html`).

## Files

| File | What it does |
|---|---|
| `index.html` | Page markup. Loads the scripts below in order. |
| `css/style.css` | All styling. Light/dark via `light-dark()` and `data-theme` on `<html>`. The tunnel is always dark. |
| `js/lbm.js` | The CPU fluid solver (`LBM` class). D2Q9 lattice Boltzmann, regularised BGK + Smagorinsky LES. UMD-style: works in browser and Node. **This is the reference implementation.** |
| `js/lbm-gpu.js` | The GPU solver (`GpuLBM`), WebGL2 fragment shader with the same physics and the same interface. Browser only. |
| `js/lbm-worker.js` | `WorkerLBM`: the CPU solver running in a Web Worker (built from `LBM.factorySource` via a Blob, so no extra file is fetched). Asynchronous: the app calls `pump()` each frame. |
| `js/geometry.js` | Car templates (`TEMPLATES`), NACA wing generator, `scene()` (placement + primitives, incl. the car ahead), rasteriser (shapes → solver cells). UMD-style. |
| `js/mesh.js` | 3D model import: STL (binary/ASCII), OBJ, GLB parsers; axis + unit detection; side profile as a centre slice (`loops`) or full outline (`tris`); `makeTemplate()`; a generated sample car. UMD-style. |
| `js/colormaps.js` | Colour lookup tables for the field views. |
| `js/view3d.js` | `View3D`: the 3D view, a small WebGL2 renderer written from scratch (no Three.js). Extrudes built-in templates to 3D with per-part widths and body shaping, draws imported meshes via `Mesh.transform3D`, and paints the live flow on the slice plane. Orbit / zoom / pinch / double-click reset. |
| `js/voxel.js` | 3D geometry: extrudes the 2D templates into 3D cars (per-part widths, plan/tumble shaping), `scene3D()`, `gridFor()` (tunnel size around a car), `voxelize()` (triangles → cells), `finish()` (road layer, gap, pocket sealing), `measure()` (frontal area, extent). UMD-style, used by `view3d.js` too. |
| `js/lbm3d.js` | `LBM3D`: the CPU **reference** 3D solver (D3Q19, same physics as `lbm.js`). Far too slow for the app; it exists for the Node tests and as the reference the GPU version is checked against. |
| `js/lbm3d-gpu.js` | `GpuLBM3D`: the 3D solver the app runs, WebGL2, sharing the 3D view's GL context. |
| `js/flow3d.js` | `Flow3D`: draws the 3D flow from the solver's textures: a ray-marched 3D cloud (the default: air faster/slower than the wind glows, or pressure, or streamwise swirl), or one slice (side / top / cross); and GPU smoke in continuous streams from a 10 × 5 nozzle rake, coloured by speed. |
| `js/photo3d.js` | Build a 3D car from pictures (shape from silhouettes): `plainCutout()` (flood-fills the background colour from the edges), `aiCutout()` (MediaPipe DeepLab-v3 from a CDN, browser only), `sizes()`, `carve()`, `surface()` (blur + naive surface nets), `build()`. UMD; the core runs in Node. |
| `js/photo-ui.js` | The "Build from pictures" window (`PhotoUI.init({useMesh, toast})`): six slots, cutout method, tolerance, car length, previews; hands the mesh to `useMesh()` like an imported STL. `window.AeroPhotos` is a test hook. |
| `js/setupcode.js` | Setup-code encoder/decoder (UMD: browser and Node); malformed codes return null. |
| `tests/setupcode.test.js` | Setup-code round-trips, Compare A/B, 3D wind and malformed-input checks. |
| `js/app.js` | UI, rendering (field, particles, streamlines, vector car), main loop, results, A/B compare, run log. A "rig" = one tunnel (solver + geometry + canvases); rig B exists only in Compare A/B mode. |
| `tests/sim.test.js` | Headless physics + stability checks (Node, CPU solver). |
| `tests/mesh.test.js` | Model import checks: all four file formats, axis/unit detection, slice and outline profiles, the sample car in the tunnel. |
| `tests/gpu-check.html` | Open in a browser: checks the Web Worker solver matches the CPU exactly and the GPU solver agrees (fields within 2e-3, forces within 2%). |
| `tests/dataset.test.js` | Training-data generator: setups are deterministic and within each control's range, about a quarter have a car ahead, a quick run writes valid rows and resumes without repeats. |
| `tests/photo3d.test.js` | Photo-to-3D (Node): a known car drawn from six sides is rebuilt at the right size and shape, left/right are not mirrored, three views and flipped pictures work, the mesh imports and voxelises, plain cutout ignores grid lines and noise. |
| `tests/sim3d.test.js` | 3D checks (Node, CPU reference): every template voxelises, touching parts feel no force in still air, symmetry, crosswind side-force sign and mirror image, stability. |
| `tests/gpu3d-check.html` | Open in a browser: the 3D GPU solver against `lbm3d.js` (fields and forces). |
| `tests/flow3d-demo.html` | A bare 3D tunnel for visual checks and screenshots: `?car=f1&cells=48&mode=0..2&axis=0..2&t=0.5&smoke=0&yaw=10&steps=600`. |

## GPU solver notes

- One draw call per step. Textures (RGBA32F, ping-pong): A = f0..f3, B = f4..f7, C = (f8, rho, ux, uy), F = force accumulated on body cells since the last read. Cell map is an R8UI texture.
- Solid cells store air at rest, so a cell that opens up (erasing, changing a slider) starts calm instead of empty.
- Forces are computed on the solid cell (sum over fluid neighbours), which is the same momentum exchange as the CPU version.
- `sync()` copies C and F back without blocking: `readPixels` into pixel-pack buffers + a fence, collected on a later frame (returns `'pending'` until the GPU is done, and the app then shrinks its batch). `syncNow()` is the blocking version for tests. A possible next step is drawing the field straight from the texture.
- The app picks the GPU by default unless WebGL is software-rendered (`GpuLBM.isSoftware()`), where the CPU is faster. Steps per frame adapt to keep ~60 fps.
- Grid widths: CPU 240/320/400, GPU 320/480/640 (Fast/Balanced/Detailed).

## Solvers in the app

The app picks, in order: the GPU (unless WebGL is software-rendered), else the Web Worker, else the plain CPU solver on the main thread. All three expose: `nx ny N cell rho ux uy speed nu steps unstable clamped movingGround setInlet() reset() setCells() readForces() sampleVelocity()`. Stepping differs: CPU `step(n)`; GPU `step(n)` + `sync()`; worker `pump()`. `readForces().steps` is 0 when nothing new arrived; the app skips those frames.
**Keep `lbm.js` self-contained inside `lbmFactory()`**: the worker copies that function's source, so it may not use anything defined outside it.

## How the simulation works (read before touching physics)

- Grid: `x` → right = flow direction, **`y` → down**. Last row (`ny-1`) is the road. Domain is `nx × 0.375·nx`.
- Cell codes in `sim.cell`: `0` fluid, `1` ground, `>= 2` body parts (`Geometry.PART`: 2 body, 3 wheel, 4 front wing, 5 rear wing, 6 user drawing). Forces are summed **per part** with the momentum-exchange method, so the UI can show which part makes drag/downforce.
- Templates are drawn in **metres, y up**; `Geometry.placement()` maps metres → cells (`toCell`) and back (`toMetres`). The model spans 42% of the tunnel width, starting at 20%.
- Boundaries: left + top = free stream (equilibrium), right = fixed-pressure outlet with an absorbing sponge layer, road = moving-wall bounce-back when "Moving road" is on.
- Lattice speed is 0.05–0.12 (mapped from 60–340 km/h). Keep it ≤ 0.13 or the solver becomes unstable.
- Coefficients: `Cd = Fx / (½·u0²·H)`, `Cdown = Fy / (½·u0²·L)`, H/L = height/length of the body's bounding box in cells. Real-world newtons scale by metres-per-cell, real dynamic pressure and the template's `width`.

### Hard-won rules — do not undo these without a test proving the new way is stable

1. **Wheels and wing pylons are `visualOnly`.** In a 2D side slice they would wall off the underbody and create sealed air pockets that blow the solver up.
2. **Parts must not touch other parts** (e.g. a wing touching the body). Touching parts make the per-part force split meaningless (one part shows "thrust"). Attached things (road-car spoiler) are labelled as `BODY`.
3. **Two-cell gap above the road.** `rasterize()` clears template cells in the two rows above the road; thinner slots under a floor create jets the grid can't resolve.
4. **`sealPockets()`** fills any air that can't be reached from the inlet. Run it after any geometry change (the app does this after applying the user's drawing).
5. **Wings need ≥ ~10 cells of chord** to behave like wings. Thin sections get a chord-line stroke so they never break up on coarse grids.
6. The **safety valve** in `lbm.js` calms cells with crazy density/velocity (for wild user drawings). Tests require it to fire **0 times** for every template; if it fires, the geometry is wrong, don't loosen the valve.
7. Wings in front of a blunt body sit in upwash and lose downforce in 2D. That is why the F1 front wing is placed ahead of the nose.
8. **Dirty air**: the car ahead is a copy of the setup's own primitives shifted forward, all labelled `PART.LEADER` (7). It is drawn and simulated but left out of every total and of the reference bounding box. `Geometry.scene()` makes the grid longer instead of shrinking the car, so cells per metre stay the same as a solo run and A/B comparisons stay fair.
9. **Imported models** (`kind: 'loops'` and `'tris'`): a centre slice is the default because a 2D run means "a slice of the car"; the full outline also includes wheels and mirrors and usually seals the underbody. Loops are filled even-odd by scanline (point-in-polygon per cell is too slow for thousands of points); the outline marks every cell centre inside any projected triangle. The model's lowest point sits on the road (minus the usual two-cell gap) unless "Raise model" is used. Imported meshes live in memory only: they are not saved to localStorage and must be imported again after a reload.
10. **3D view keeps the 2D canvases alive**: they still render every frame (at the grid's own aspect ratio, even when the tunnel box is 16:9) because the 3D slice texture is made from the field image, the smoke canvas and the streamlines. Solid cells are transparent in the field image so the 3D car shows through the plane.

## 3D wind tunnel (v0.6)

- **Coordinates are different from 2D**: metres and cells both have **y up**, x = flow direction, z across (+z = the car's left). Cell (i, j, k) has index `i + nx*(j + ny*k)`; centre at `x0 + (i+0.5)s, (j-0.5)s, (k+0.5-nz/2)s` (`Voxel.gridFor`). Layer `j = 0` is the road (code 1); the road surface is y = 0.
- Built-in templates become 3D by extrusion (`Voxel.extrude`); imported meshes use their own triangles (`Mesh.transform3D`). Both go through `voxelize()` then `finish()`.
- Tunnel size (`gridFor`): 0.6 car lengths ahead, 1.4 behind, ≥ 3× the car's height, ≥ 3.2× its half-width each side. Cells per car length: 40 / 56 / 72 (Fast / Balanced / Detailed, `CELLS3` in app.js). Balanced ≈ 0.4 M cells for an F1, ~90 MB of GPU memory.
- GPU layout: the 3D grid is a 2D "atlas" texture, texel `(x, y + ny*z)`. Seven RGBA32F render targets per ping-pong set: f0–f15 in four, f16–f18 in the fifth, `(rho, ux, uy, uz)` in the sixth, force in the seventh. Needs `MAX_DRAW_BUFFERS ≥ 7` and `ny*nz ≤ MAX_TEXTURE_SIZE`; `GpuLBM3D.unsupportedReason(gl)` says why not. The flow is drawn straight from the macro texture (`macroTexture()`), never read back; only forces come back (PBO + fence, every ≥ 30 steps).
- Boundaries are the 2D ones in 3D: inlet / top / sides = free-stream equilibrium, outlet = equilibrium at the local velocity with rho 1, sponge over the last 8% of the length. Road: **moving road = equilibrium wall** (air leaving the road gets `feq(1, (uw, 0, 0))`), still road = half-way bounce-back. `setInlet(speed, yaw, pitch)`: +yaw = wind from the car's right (pushes it to +z, its left); +pitch = air rising, like the 2D flow angle.
- Coefficients use the frontal area (`measure()`, cells projected on the y-z plane), as published car figures do: `Cd = Fx/(½u0²A)`, downforce coefficient `= −Fy/(½u0²A)` (y is up), side `Cs = Fz/(½u0²A)`. Real forces: `C × ½ρv² × A·s²`.
- Lattice speed is capped at 0.1 in 3D; viscosity is `LBM3D.DEFAULT_NU = 0.003`.

### 3D rules — keep these

11. **Forces use gauge pressure** (`f − W[i]` in the momentum exchange, both solvers). Without it, parts that touch (pylons on the body, wheels against the body) pick up the full ambient pressure ρ/3 on their hidden contact faces, about 70× the dynamic pressure, and one part shows huge "thrust". The car's total is the same either way. `tests/sim3d.test.js` checks this.
12. **ν = 0.003, not 0.01.** At 0.01 the car-length Reynolds number was ~400, boundary layers were a quarter of the car long and Cd read far too high (F1 3.3, road car 2.5 at 40 cells). With 0.003 and the equilibrium road (rule 12b), Fast gives F1 Cd ≈ 1.9 (slight lift), road car ≈ 2.0: still high, as expected for this grid and Reynolds number.
12b. **Moving road = equilibrium wall, not moving-wall bounce-back.** With bounce-back plus the moving-wall term, at ν below ~0.01 a one-cell odd-even ripple in ux (0.12 / 0.07 alternating) grew along the two layers above the road from the inlet and polluted every result. The equilibrium road removes it completely (checked at yaw 0° and 10°). Check with a velocity profile along x at j = 1–2 if you touch the road boundary.
13. **Thin parts are under-resolved**: at 40–72 cells per car a cell is 8–14 cm, so wings are a couple of cells thick and the floor sits one cell above the road (`finish()` clears layer 1, like the 2D gap rule). The F1 shows lift in 3D for this reason. The UI says so (`#note3d`, `#explain3d`); don't hide it. Raising the car two cells removes the lift only by floating the wheels, so it isn't a fix. Real fixes: finer grids near the road (grid refinement), or WebGPU compute for more cells.
14. **3D wind replaces rig A's solver** (`r.is3D`); Compare A/B is switched off and disabled in that mode, drawing and the probe are hidden. `rebuild3D()` re-voxelises (~0.1 s) and is throttled to 4× a second while sliders move; if the tunnel size changes it restarts the solver (`newSim3D`).
16. **3D cloud** (`VOL_FS` in flow3d.js): drawn as the far faces of a box around the car with no depth test; the march stops at the first solid or road cell (that is what hides air behind the car). Samples never go below the first air layer (the road is stored at rest and would show as slow air). Swirl in the cloud is streamwise vorticity only, on purpose. The step grows (up to 3×) when frames take over 45 ms. The macro texture uses LINEAR filtering when `OES_texture_float_linear` exists; the solver itself only uses `texelFetch`, so this changes nothing in the physics.
15. Setup codes get a trailing `-w-<yaw>` in 3D wind mode (never together with `-b-`).

## Build from pictures (v0.7)

- Picture conventions (u →, v ↓): left = seen from the car's left, nose on the left; right = from its right, nose on the right; front / rear = from ahead / behind; top / bottom = nose on the left. `PROJECT` in photo3d.js holds the mapping; `flip` mirrors a picture. Output mesh: x = length from the nose, y up, z across (+z = the car's left), metres.
- Sizes come from the cropped silhouettes' proportions and the length the user types: side → height, top → width, else front/rear proportions. Needs a side or top view, and at least two pictures.
- Carving keeps a cell only if every picture sees car there; each mask is grown by 1.2% first so photos that don't line up perfectly don't shave thin parts. 140 cells along the length, then a 1-2-1 blur and surface nets at 0.5.
- A silhouette method can't see concave or hidden shapes (a spoiler above the body looks the same as one on the other side; a dished bonnet stays filled). Say so if asked.
- Multiple shapes: `plainCutout().largeBlobCount` counts components strictly over 15% of the largest after noise removal, before retaining the largest. Uncropped slots with more than one show the drag-to-pick warning (including AI/fallback paths).
- Model-section Save STL uses `TEMPLATES.custom.mesh.tris` and `Photo3D.toSTL` for the loaded imported, sample or photo model. Enabled only while that model is selected (`S.tpl === 'custom'`, `updateSaveSTL()` in `renderModels`); exports original coordinates/units, without setup-slider transforms.
- Preview cropping: drag on a loaded preview to crop, or use Reset crop to restore the full source. Each slot retains its own original image and crop in source pixels; cutout reruns on the crop. Flip only changes display/carving orientation. Stale asynchronous cutouts must not replace a newer crop or picture.
- STL export: `Photo3D.toSTL(tris)` returns a binary STL ArrayBuffer in metres (x from nose, y up, z across), preserving triangle order and winding. Save as STL in the picture window downloads the last successful build; reopen the window after building to save it. STL has no standard unit field: import using metres.
- Background builds: `Photo3D.buildAsync()` creates a Blob worker from the self-contained `photo3DFactory`, with stage progress and AbortSignal cancellation. Keep `build()` synchronous for Node. Input masks are cloned; result triangle/grid buffers are transferred. Worker errors are shown without a main-thread fallback; closing the dialog terminates the job. Do not add outer-scope dependencies to the factory.
- Auto cutout: plain flood fill first; if under 60% of the picture's edge matches the background colour, the AI is used. The AI module (MediaPipe tasks-vision 0.10.14 + the DeepLab-v3 model from Google's storage) is loaded by dynamic `import()` only on first use; if it fails (offline), the plain cutout is kept and the slot says so. The AI path can't run in the offline sandbox: test it in a real browser.

## AI drag prediction, part 1: training data

- `tools/make-dataset.js` runs the 2D CPU solver on random setups (every control uniform on its own step, toggles 50/50, a car ahead in ~25%, 80–320 km/h) and appends JSON Lines to `data/dataset-2d.jsonl` (`data/README.md` lists the fields). Case `i` + seed always gives the same setup; cases already in the file are skipped, so runs can be stopped (`--minutes`) and resumed. `--workers` uses worker_threads, one case per core.
- It measures exactly like the app: settle 2.2 car lengths of air travel (`SETTLE_TIME`), coefficients per frontal height / car length, car ahead not counted. With a car ahead, settling is measured from 5% of the **base grid width** (`NX`, as `r.base` in app.js): `pl` has no `base` field, and reading one gave a settling time of zero and junk rows (Cd ±1.5 between windows). The tool now refuses a non-positive settling time.
- Then 8 windows of a quarter car length each; `cdSpread` is the spread of their means.
- 120 cases (40 per car, seed 1, grid 320) took ~50 min on 2 cores, 0 failures, 0 clamping. A leave-one-out linear model already gets R² 0.89–0.98 for Cd per car, 0.65–0.93 for Cdown: enough signal for part 2.
- `tests/dataset.test.js` checks the sampling (deterministic, within range/step, ~25% car ahead) and a quick run end to end, including resume. `npm run dataset:quick` is a 5-second smoke run.

## Low power (v0.6.3)

- **Eco grid**: 2D 200 (CPU) / 240 (GPU) cells long, 3D 32 cells per car length (`GRIDS`, `CELLS3`). Halving cells per car length is ~8× fewer 3D cells and half the steps to settle, so ~16× less work per result.
- **Low power mode** (`S.lowPower`, the toggle in Display): stops stepping once a result is done (`r.done`, set in `updateStatus`: converged and past 1.6× the settling time, or 2.5× the settling time for an unsteady wake; `resetAverages()` clears it, so any change restarts), caps the frame loop at ~30 fps, lowers the step batch caps, draws at 1× pixel ratio, uses 12k smoke particles instead of 32k, and marches the 3D cloud at 1/3 resolution instead of 1/2. While everything is done, frames are redrawn only when the camera or the tunnel size changes, or twice a second.
- It is on by default on touch devices and when the Battery API says the laptop is unplugged, unless the user has set it (`S.lowPowerSet`).
- **3D speed test** (`speedTest3D`/`autoPick3D` in app.js): when 3D wind starts and the user has never picked a grid (`S.qualityManual`), 28 steps on a 64×24×32 grid measure cell updates per second; the finest grid that settles in about 35 s is chosen (work ≈ 35c · 2.7c³ cell updates for c cells per car length, at 45% of the measured rate to leave room for drawing). Very slow machines also get Low power mode.

## Releasing

- **Bump the `?v=` on every `<script>` and stylesheet link in `index.html`** (and the version in the header) whenever any JS or CSS changes. GitHub Pages lets browsers cache files for ~10 minutes; without the new `?v=` a visitor can get the new `index.html` with old scripts, and the app breaks in confusing ways (this happened with v0.6.1).

## Coding conventions

- Vanilla ES2020+, no framework, no bundler, no npm dependencies (yet). A library is OK only if it does real work (e.g. Three.js in phase 6) and is pinned to an exact version from cdnjs/jsdelivr.
- `lbm.js` and `geometry.js` must keep working in Node (the tests import them). No DOM access in those files.
- Keep the solver's inner loop allocation-free (typed arrays, no closures per cell).
- Escape any user-provided or loaded text before putting it in HTML (`esc()` in app.js).
- localStorage is only for convenience (settings, run log) and must be wrapped in try/catch.
- Small, focused commits. One feature per branch/PR. Update this file and the README when behaviour changes.

## Roadmap (do phases in order; each item should leave the app working)

**Phase 1 — 2D wind tunnel ✅ (v0.1)**
CPU solver, 6 templates, setup sliders, presets, wind speed/angle, moving road, speed/pressure/swirl views,
smoke + streamlines, probe, draw/erase obstacles, per-part forces, history chart, run log + CSV.

**Phase 2 — Speed & part builder (v0.2)**
- 2.1 ✅ GPU solver (WebGL2) with CPU fallback, validated against the CPU solver (`tests/gpu-check.html`). Grids up to 640×240.
- 2.2 ✅ CPU solver in a Web Worker (bit-identical to `lbm.js`), and non-blocking GPU read-back (PBO + fence).
- 2.3 ✅ Part builder: F1 nose height, front/rear flap angles, beam wing, diffuser angle; supercar wing height, diffuser, front splitter; road car rear shape (fastback / notchback / estate, the DrivAerNet++ families). New control type `choice` (segmented buttons).
- 2.4 ✅ Compare A/B: second tunnel with its own setup, same model and wind; headline numbers show B and the % change; chart overlays B dashed; run log saves both.

**Phase 3 — Compare & share (v0.3)**
- ✅ Shareable setups: a setup code (letters, digits, hyphens) in the page `#hash`, plus Copy / Paste-and-Load in the Share setup panel. Format is documented above `encodeSetup()` in js/setupcode.js. **Adding or reordering a template control changes the code format**; old codes then fail to load (they fail safely, returning null).
- ✅ Run log as JSON (copy) and JSON import (file input, sanitised).
- ✅ One-click design report: Markdown with setup, results (A/B with % change) and per-part forces, copied to the clipboard.
- ✅ Dirty air: per-setup "Car ahead" toggle + gap (0.25–0.9 car lengths). Tests confirm the slipstream cuts drag and the wings lose downforce.
- ⏳ Run log charts (drag vs downforce scatter).

**Phase 4 — Import real shapes (v0.4)**
- ✅ Upload `.stl` / `.obj` / `.glb` (uncompressed); length/up axes and units (mm, cm, m) detected and adjustable; flip front/back and upside down; real length; raise model; centre slice at any position across the width, or the full outline. Sample sedan generated in code.
- ✅ Optional published 3D Cd per model, carried into the run log, CSV and report (with the note that 2D and 3D values aren't comparable directly).
- ⏳ Bundle a few **DrivAerNet++** cars (MIT; github.com/Mohamedelrefaie/DrivAerNet), pre-converted to small JSON profiles, with their published drag; plot AeroLab's 2D Cd against theirs to show the ranking agrees. Needs the dataset downloaded locally (the files are large).
- ⏳ Keep the last imported model in IndexedDB so it survives a reload.
- ⏳ Top profile (for the phase 5 crosswind view).
- Never ship copyrighted / branded car models in the repo; users upload their own.

**Phase 5 — Crosswind & AI**
- ✅ Crosswind (v0.6): the 3D wind mode takes a yaw angle (±20°) and reports the side force. A 2D top-view mode is no longer needed.
- AI drag prediction: ✅ part 1, training data from AeroLab's own 2D solver (`tools/make-dataset.js`, `data/dataset-2d.jsonl`). ✅ part 2 (v0.7.6): a small model per car (plain JS, no library needed at this size) trained on that data, shipped as a JSON of weights, showing an instant Cd/Cdown estimate while sliders move, with its error from held-out cases. Later: DrivAerNet++ for real 3D cars.

**Phase 6 — 3D**
- ✅ 3D view (v0.5): orbit around the car with the 2D flow shown on the simulated slice plane. The physics is still 2D; the HUD says so in 3D mode.
- ✅ 3D wind (v0.6): D3Q19 lattice Boltzmann on WebGL2 (`lbm3d-gpu.js`, checked against the CPU reference `lbm3d.js`), voxelised cars, slices and GPU smoke, crosswind, frontal-area coefficients.
- ⏳ Finer 3D grids: a WebGPU compute version (fewer memory copies than 7 render targets), or grid refinement near the car and road, so wings and the floor resolve and F1 downforce appears in 3D.
- ⏳ 3D probe (click the slice to read speed/pressure), streamlines in 3D, and a run-log comparison of 2D vs 3D Cd.

Ideas parked for later: track presets beyond Monaco/Monza, link to a "Kuching Grand Prix" racing game where the car's drag/downforce change lap time.

## Working with two AI agents

This repo is worked on by both **Codex** and **Claude**. Rules so they don't trip over each other:
- `AGENTS.md` (this file) is the single source of truth. `CLAUDE.md` just points here.
- Work on a branch named `phase-X.Y-short-name`, open a PR, describe what changed and how it was tested.
- Leave a short note at the bottom of this file under "Log" when you finish a roadmap item.

## Log

- 2026-11-27 — Phase 1 (v0.1) built: solver, templates, UI, tests. (Claude)
- 2026-11-27 — Project named AeroLab (was "Slipstream" during the first build). (Claude)
- 2026-11-27 — Phase 2.1, 2.3, 2.4 done (v0.2): GPU solver, part builder, Compare A/B. 2.2 still open. (Claude)
- 2026-11-28 — v0.5: 3D view (WebGL2, own renderer), solid cells now transparent in the field image. (Claude)
- 2026-11-28 — v0.4: phase 4 import (STL/OBJ/GLB, slice/outline, orientation, sample car, published Cd). (Claude)
- 2026-11-28 — v0.3: 2.2 (worker + async GPU read-back) and phase 3 except the run-log chart: setup codes, JSON, report, dirty air. (Claude)
- 2026-11-29 — v0.6: 3D wind tunnel (D3Q19 on WebGL2 + CPU reference, voxeliser, slices, GPU smoke, crosswind/side force, frontal-area coefficients), gauge-pressure force fix, ν 0.003, 3D tests. Deployed to GitHub Pages. (Claude)
- 2026-11-29 — v0.6.1: 3D cloud (volume rendering of speed / pressure / swirl) as the default 3D view of the air, smoke as continuous streams from a nozzle rake. (Claude)
- 2026-11-29 — v0.6.2: version stamps on scripts/CSS so browsers never mix old and new files. (Claude)
- 2026-11-29 — v0.6.3: Low power mode, Eco grid, 3D speed test that picks the grid, reduced-resolution 3D cloud. (Claude)
- 2026-11-29 — v0.7: Build a 3D model from up to six pictures (plain or AI cutout, silhouette carving, surface nets) and test it in 2D or 3D wind. (Claude)
- 2026-11-29 — v0.7.1: Extracted share codes into the Node/browser UMD module setupcode.js; added round-trip and malformed-code tests to npm test, with strict suffix and road-flag validation. (Codex)
- 2026-11-30 — v0.7.2: Added per-slot preview crops with Reset crop and fresh cutouts, plus Save as STL for the last photo model; binary STL writer tested through Mesh.parseSTL. (Codex)
- 2026-11-30 — v0.7.3: Warn on multiple large shapes in uncropped picture slots; added Model-section Save STL for loaded meshes, with blob-count regression tests. (Codex)
- 2026-11-30 — v0.7.5: Photo reconstruction now runs in a Blob Web Worker with stage progress, cancellation and cleanup; synchronous build retained and worker parity/error tests added. Browser verification assigned to Claude. (Codex) Merged with v0.7.1–v0.7.3 and browser-checked by Claude.
- 2026-11-30 — AI drag prediction part 1: tools/make-dataset.js (resumable, multi-core) and data/dataset-2d.jsonl with 120 settled 2D cases; dataset tests. No UI change, no version bump. (Claude)

- 2026-11-30 — v0.7.6: AI drag prediction part 2: deterministic five-fold ridge/network selection per car, shared feature encoder and predictor, JSON weights with held-out errors, and instant 2D estimates during settling. Added training/predictor tests; browser verification left to Claude. (Codex)
- 2026-11-30 — Prediction test: retrained model compared with a 1e-9 relative tolerance (Math.tanh/exp differ in the last bits between Node versions/CPUs, 2.5e-15 seen), so `npm test` passes on any machine. When checking a test run, look at the exit status, not only the PASS lines. (Claude)

- 2026-11-30 — v0.7.7: Plain-language AI estimates with per-target errors, retained Cd comparison after settling, and explicit 80–320 km/h coverage message. Updated prediction tests; browser check left to Claude. (Codex)
