# AeroLab

**Live demo: [malcolm-simkk.github.io/aerolab](https://malcolm-simkk.github.io/aerolab/)**

**A browser wind tunnel for cars.** Pick an F1 car, a supercar or a road car, tweak the wings, ride height and DRS,
set the wind speed and angle, and watch the air flow around it live, with drag and downforce read-outs for every part.

No install and no server: it runs in plain JavaScript in any modern browser, on the graphics card when there is one.

## Features (v0.5)

- **Real fluid simulation**: a lattice Boltzmann solver (D2Q9, regularised collision, Smagorinsky turbulence model) written from scratch, in three forms: a WebGL2 shader for the GPU, plain JavaScript in a background Web Worker, and the same code on the main thread as a fallback. A test page checks they agree.
- **Six models**: F1 car, supercar, road car, plus classic reference shapes (Ahmed body, cylinder, NACA 4412 airfoil).
- **Import your own car**: load an `.stl`, `.obj` or `.glb` (for example a DrivAerNet++ research car) and run a centre slice or its full side outline. Units and orientation are detected and can be adjusted. A generated sample sedan is built in.
- **Part builder**: ride height, nose height, front and rear wing and flap angles, DRS, beam wing, diffuser angle, wing height, front splitter, road-car rear shape (fastback, notchback, estate), with presets (Monaco max downforce, Monza low drag).
- **Compare A/B**: run two setups side by side in the same wind and see the % change in every number.
- **Dirty air**: put an identical car ahead of yours and watch the slipstream cut drag while the wings lose downforce.
- **Share and export**: setup codes in the page link, run log as CSV or JSON (and JSON import), and a one-click Markdown report.
- **Wind controls**: 60–340 km/h, flow angle ±10°, moving road.
- **Three views**: air speed, pressure, swirl (vorticity), with smoke particles and streamlines.
- **3D view**: rotate around a 3D version of the car with the live airflow painted on the simulated slice. The renderer is written from scratch in WebGL2.
- **Probe and draw**: hover to read local speed and pressure; draw your own obstacles or erase parts of the car.
- **Measurements**: drag and downforce coefficients, forces in newtons and kilograms, efficiency, drag power, a per-part breakdown and a history chart.
- **Run log**: save runs, compare setups, copy them as CSV.

## Run it

```bash
python3 -m http.server 8000   # open http://localhost:8000
```

Or open `index.html` directly. To run the tests: `npm test` (Node 18+; model import checks run first and take seconds). To check the GPU and worker solvers against the CPU one, open `tests/gpu-check.html` in a browser.

## What the numbers mean (and don't)

This is a **2D side slice**: every shape behaves as if it were infinitely wide. That means:

- Coefficients are higher than published 3D values (a 2D cylinder has Cd ≈ 1.2–1.5; a real car ≈ 0.3).
- Some 3D effects can't exist: air can't go *around* the sides, so wheels and wing pylons are drawn but not simulated, and the F1 floor can't make its real ground-effect downforce.
- The simulation runs at a Reynolds number in the hundreds to low thousands, not the tens of millions of a real car.

**Trust the trends**, not the absolute values: more wing angle means more downforce and more drag, DRS cuts both, ride height and wind angle change the flow. The test suite (`tests/sim.test.js`) checks exactly these trends.

## How it works

| Part | File |
|---|---|
| Fluid solver (CPU, reference) | `js/lbm.js` |
| Fluid solver (GPU, WebGL2) | `js/lbm-gpu.js` |
| Fluid solver (CPU, Web Worker) | `js/lbm-worker.js` |
| Car shapes and rasterisation | `js/geometry.js` |
| 3D model import | `js/mesh.js` |
| UI, rendering, results | `js/app.js` |

On a graphics card the solver runs hundreds to thousands of steps per second on grids up to 640×240; without one, the CPU version runs about 100–250 steps per second on smaller grids. The roadmap is in [AGENTS.md](AGENTS.md).

## Roadmap

1. ✅ 2D wind tunnel
2. ✅ GPU solver, CPU worker, part builder, Compare A/B
3. ✅ Share, export, report and dirty air (run-log chart still to do)
4. ✅ Import your own 3D models (next: bundled DrivAerNet++ cars to validate against)
5. Crosswind (top view) and AI drag prediction
6. 3D: ✅ 3D view; a true 3D solver is next

## Credits

Built by Malcolm Sim (UNIMAS). Turbo colour map by Google (Apache-2.0). Reference shapes: Ahmed body (Ahmed et al., 1984), NACA 4-digit airfoils.
