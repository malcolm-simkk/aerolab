# AeroLab

**Live demo: [malcolm-simkk.github.io/aerolab](https://malcolm-simkk.github.io/aerolab/)**

![AeroLab 3D wind: an F1 car in a 10° crosswind, with a speed slice through the air and smoke streaks](docs/aerolab-3d-wind.png)

**A browser wind tunnel for cars.** Pick an F1 car, a supercar or a road car, tweak the wings, ride height and DRS,
set the wind speed, angle and crosswind, and watch the air flow around it live, in 2D or full 3D, with drag and downforce read-outs for every part.

No install and no server: it runs in plain JavaScript in any modern browser, on the graphics card when there is one.

## Features (v0.7.7)

- **Instant 2D estimates** for F1, supercar and road-car setups while the flow settles, updated as sliders move. Each says how close it usually is, using a separate error for Cd and Cdown. After settling, a short line compares the AI Cd with the simulator. Trained on 40 cases per car at base grid 320; these are approximate 2D solver values, not real-car or 3D coefficients. Estimates hide for 3D wind, other models, drawn geometry, nonzero flow angle, or a stationary road. Speeds outside 80–320 km/h show a coverage message. Compare A/B shows each setup separately.

- **Build a car from pictures (new in v0.7)**: add pictures of a car from the side, front, top and so on (up to six), and AeroLab cuts the car out of each one, carves a 3D model that matches every outline, and puts it in the tunnel. Blueprints and photos on a plain background use a fast colour cutout; busy street photos use an AI cutout (Google MediaPipe, about 3 MB, downloaded the first time). The pictures never leave your device. Drag a rectangle on a preview to crop one view out of a blueprint sheet; load the sheet into multiple slots for different views. Reset crop restores the full picture. Uncropped pictures with several large shapes show a prompt to pick one view. After building, reopen the window and choose **Save as STL** to download the last built model (binary STL, coordinates in metres). Building runs in the background (a Web Worker) with a progress bar, so the page never freezes; closing the window cancels it.
- **Full 3D wind tunnel (new in v0.6)**: the whole car in a box of air, simulated in 3D on your graphics card (D3Q19 lattice Boltzmann, up to about a million cells). Air goes over, under and around the sides; crosswind up to ±20° with the side force it creates; a 3D cloud showing where the air is slower or faster than the wind (or pressure, or the swirling vortices behind the car); a slice through the air (side, top or cross-section); and smoke streams from a rake of nozzles ahead of the car, carried by the simulated flow and coloured by speed. Coefficients use the car's frontal area, like published figures.

- **Real fluid simulation**: a lattice Boltzmann solver (D2Q9, regularised collision, Smagorinsky turbulence model) written from scratch, in three forms: a WebGL2 shader for the GPU, plain JavaScript in a background Web Worker, and the same code on the main thread as a fallback. A test page checks they agree.
- **Six models**: F1 car, supercar, road car, plus classic reference shapes (Ahmed body, cylinder, NACA 4412 airfoil).
- **Import your own car**: load an `.stl`, `.obj` or `.glb` (for example a DrivAerNet++ research car) and run a centre slice or its full side outline. Units and orientation are detected and can be adjusted. A generated sample sedan is built in.
- **Part builder**: ride height, nose height, front and rear wing and flap angles, DRS, beam wing, diffuser angle, wing height, front splitter, road-car rear shape (fastback, notchback, estate), with presets (Monaco max downforce, Monza low drag).
- **Compare A/B**: run two setups side by side in the same wind and see the % change in every number.
- **Dirty air**: put an identical car ahead of yours and watch the slipstream cut drag while the wings lose downforce.
- **Share and export**: setup codes in the page link, run log as CSV or JSON (and JSON import), and a one-click Markdown report.
- **Runs on modest computers**: a quick speed test picks the 3D grid for your machine (Eco, Fast, Balanced or Detailed), and Low power mode stops simulating once the numbers settle, caps the frame rate and draws more lightly. It switches on by itself on phones and laptops running on battery.
- **Wind controls**: 60–340 km/h, flow angle ±10°, crosswind ±20° (3D), moving road.
- **Three views**: air speed, pressure, swirl (vorticity), with smoke particles and streamlines.
- **3D view**: rotate around a 3D version of the car with the live 2D airflow painted on the simulated slice. The renderer is written from scratch in WebGL2 (no Three.js).
- **Probe and draw**: hover to read local speed and pressure; draw your own obstacles or erase parts of the car.
- **Measurements**: drag and downforce coefficients, forces in newtons and kilograms, efficiency, drag power, a per-part breakdown and a history chart.
- **Run log**: save runs, compare setups, copy them as CSV.

The Model section also has **Save STL** for the loaded imported, sample or photo-built mesh. It preserves the source coordinates and units (photo models use metres); setup sliders do not alter this export. It can be clicked only while that loaded model is the one selected.

## Run it

```bash
python3 -m http.server 8000   # open http://localhost:8000
```

Or open `index.html` directly. To run the tests: `npm test` (Node 18+; setup-code and model import checks run first and take seconds, `npm run test:3d` runs only the 3D checks). To check the GPU solvers against the CPU ones, open `tests/gpu-check.html` (2D) and `tests/gpu3d-check.html` (3D) in a browser.

Share codes preserve the existing format, including Compare A/B (`-b-`) and 3D wind (`-w-<yaw>`). Malformed codes return `null`, including invalid road flags, extra tokens and combined A/B + 3D wind suffixes. Numeric values still clamp to the supported ranges. Run `node tests/setupcode.test.js` for just these checks.

The 3D wind mode needs a graphics card with WebGL2 and float render targets (almost every desktop and laptop browser from the last few years).

## What the numbers mean (and don't)

**2D mode** is a side slice: every shape behaves as if it were infinitely wide. That means:

- Coefficients are higher than published 3D values (a 2D cylinder has Cd ≈ 1.2–1.5; a real car ≈ 0.3).
- Some 3D effects can't exist: air can't go *around* the sides, so wheels and wing pylons are drawn but not simulated, and the F1 floor can't make its real ground-effect downforce.
- The simulation runs at a Reynolds number in the hundreds to low thousands, not the tens of millions of a real car.

**3D wind** removes those limits but runs on a coarse grid (8–14 cm per cell) at a low Reynolds number, so drag reads high and thin parts (wings, the floor and the gap under the car) are only a cell or two thick. It shows the overall flow, the wake vortices and crosswind well, but under-predicts downforce; at these grids the F1 even shows a little lift. The app says this next to the results.

**Trust the trends**, not the absolute values: more wing angle means more downforce and more drag, DRS cuts both, ride height and wind angle change the flow. The test suites (`tests/sim.test.js`, `tests/sim3d.test.js`) check exactly these trends, plus 3D symmetry and crosswind direction.

## How it works

| Part | File |
|---|---|
| Fluid solver (CPU, reference) | `js/lbm.js` |
| Fluid solver (GPU, WebGL2) | `js/lbm-gpu.js` |
| Fluid solver (CPU, Web Worker) | `js/lbm-worker.js` |
| Car shapes and rasterisation | `js/geometry.js` |
| 3D model import | `js/mesh.js` |
| 3D cars, voxeliser, tunnel sizing | `js/voxel.js` |
| 3D fluid solver (CPU, reference) | `js/lbm3d.js` |
| 3D fluid solver (GPU, WebGL2) | `js/lbm3d-gpu.js` |
| 3D view and 3D airflow drawing | `js/view3d.js`, `js/flow3d.js` |
| Share-code encoder/decoder (browser + Node) | `js/setupcode.js` |
| UI, rendering, results | `js/app.js` |

On a graphics card the 2D solver runs hundreds to thousands of steps per second on grids up to 640×240; without one, the CPU version runs about 100–250 steps per second on smaller grids. The 3D solver keeps the whole flow on the graphics card (the grid is packed into 2D textures, seven render targets per step) and only copies the forces back, a few times a second. The roadmap is in [AGENTS.md](AGENTS.md).

## Roadmap

1. ✅ 2D wind tunnel
2. ✅ GPU solver, CPU worker, part builder, Compare A/B
3. ✅ Share, export, report and dirty air (run-log chart still to do)
4. ✅ Import your own 3D models (next: bundled DrivAerNet++ cars to validate against)
5. ✅ Crosswind (in 3D wind); AI drag prediction still to do
6. ✅ 3D view and ✅ full 3D wind tunnel; next: finer 3D grids (WebGPU or refinement near the car) so wings and floor resolve

## Credits

Built by Malcolm Sim (UNIMAS). Turbo colour map by Google (Apache-2.0). Reference shapes: Ahmed body (Ahmed et al., 1984), NACA 4-digit airfoils.

### Training the instant estimates

Run `npm run train:model` to regenerate `data/model-2d.json` and its identical classic-script
companion `data/model-2d.js` (for offline/file:// use). Plain Node, no dependencies; training
120 rows takes a few seconds. See [data/README.md](data/README.md) for features, validation,
and limitations. Run `npm run test:prediction` for focused training and predictor tests.
