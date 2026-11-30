# AeroLab training data

`dataset-2d.jsonl` holds 2D wind-tunnel results for random setups of the F1 car, the supercar and
the road car, one JSON object per line. It is the training data for the AI drag prediction
(roadmap). Made with `tools/make-dataset.js` (grid 320 wide, seed 1, cases 0–119).

| field | meaning |
| --- | --- |
| `i`, `seed` | case number and seed: `caseFor(i, seed)` in the tool recreates the setup |
| `template` | `f1`, `supercar` or `road` |
| `speed` | wind speed, km/h (80–320; sets the lattice speed exactly as the app does) |
| `params` | every setup control (`wheels` is drawing only and always on) |
| `cd` | drag coefficient, 2D: drag ÷ (½ρv² × frontal height), as shown in the app |
| `cdown` | downforce coefficient, 2D: downforce ÷ (½ρv² × car length); negative = lift |
| `cdSpread`, `cdownSpread` | spread of the averaging-window means: how unsteady the wake was |
| `ok`, `clamped` | the run stayed stable; how often the solver's safety valve acted (0 in all rows) |
| `steps`, `grid`, `nx`, `seconds` | run length, grid size, wall time |

These are 2D-slice numbers: compare setups with each other, not with published 3D figures.
A car ahead (`carAhead`) is shown but its forces are not counted, as in the app.

Add more rows with `npm run dataset -- --cases 300 --workers 4` (it skips cases already in the
file; about 30–60 s per case per CPU core).
