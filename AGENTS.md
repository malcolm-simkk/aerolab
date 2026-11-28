# AGENTS.md — AeroLab

Instructions for AI coding agents (Codex, Claude Code, Copilot…) working on this repo.
Read this whole file before changing anything.

## What this project is

**AeroLab** is a browser wind tunnel for cars, built by Malcolm Sim (UNIMAS) as a portfolio project.
Users pick a car (F1, supercar, road car) or a reference shape, change its setup (wing angles, ride
height, DRS…) and the wind (speed, angle, moving road), and watch live airflow plus drag/downforce numbers.

- Look and feel: a **professional engineering tool** (calm, precise, numbers first), not a game.
- Scope: both **F1/open-wheel** and **road/supercars**.
- Honesty matters: the README and UI state the limits of a 2D simulation. Never present 2D numbers as real-car values.

## Run it

No build step, no dependencies. Plain HTML/CSS/JS loaded with classic `<script>` tags.

```bash
python3 -m http.server 8000     # then open http://localhost:8000
# or just double-click index.html (works from file:// too)
npm test                        # model-import checks, then physics checks (a few minutes)
npm run test:quick              # model-import checks only (seconds)
```

**Always run `npm test` before you finish a task that touches `js/lbm.js`, `js/geometry.js` or `js/mesh.js`.** All checks must pass (`npm run test:mesh` alone takes seconds).
**If you change physics in one solver, change the other the same way** and open `tests/gpu-check.html` to confirm they still agree.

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
| `js/app.js` | UI, rendering (field, particles, streamlines, vector car), main loop, results, A/B compare, run log. A "rig" = one tunnel (solver + geometry + canvases); rig B exists only in Compare A/B mode. |
| `tests/sim.test.js` | Headless physics + stability checks (Node, CPU solver). |
| `tests/mesh.test.js` | Model import checks: all four file formats, axis/unit detection, slice and outline profiles, the sample car in the tunnel. |
| `tests/gpu-check.html` | Open in a browser: checks the Web Worker solver matches the CPU exactly and the GPU solver agrees (fields within 2e-3, forces within 2%). |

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
- ✅ Shareable setups: a setup code (letters, digits, hyphens) in the page `#hash`, plus Copy / Paste-and-Load in the Share setup panel. Format is documented above `encodeSetup()` in app.js. **Adding or reordering a template control changes the code format**; old codes then fail to load (they fail safely, returning null).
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
- Top-view mode so wind can come from any yaw angle.
- AI drag prediction: a small surrogate model trained offline on DrivAerNet++ data, run in the browser (ONNX Runtime Web or TensorFlow.js) for instant estimates while sliders move.

**Phase 6 — 3D**
- ✅ 3D view (v0.5): orbit around the car with the 2D flow shown on the simulated slice plane. The physics is still 2D; the HUD says so in 3D mode.
- ⏳ 3D LBM on WebGPU (D3Q19, coarse grid), slices through the 3D field, so air can go around the sides.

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
