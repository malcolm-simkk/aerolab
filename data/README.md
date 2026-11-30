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

## Part 2: instant model

`npm run train:model` reads this JSONL file and writes `model-2d.json` plus `model-2d.js`.
The latter is the same data wrapped as a global so opening index.html directly needs no fetch.
The JSON includes source SHA-256 (LF-normalized), feature schemas, normalizers, weights, per-car sample counts,
fold indices, candidate scores, and held-out MAE/RMSE in target order `[cd, cdown]`.
CLI overrides: `node tools/train-model.js --input FILE.jsonl --output FILE.json`.

Features are every setup control except visual-only wheels, plus speed. Booleans become 0/1;
road-car shape is one-hot encoded. Gap becomes zero with carAhead off. Encoding is shared with
the browser predictor. Malformed, unstable, clamped, duplicate-feature or non-320-base-grid
rows fail training; at least 10 cases per car are required. The shipped data has 40 each.

For each car, deterministic shuffled five-fold cross-validation compares ridge (lambda 1)
with an 8-unit tanh hidden-layer network (linear outputs, 600 full-batch Adam steps, learning
rate 0.01, weight penalty 0.01). Each fold fits input AND target normalization using only its
training cases. Selection minimizes mean absolute error divided by each training fold's target
standard deviation, averaged equally across Cd/Cdown. The winner is refit on all car rows.
The displayed “usually within ±” is its out-of-fold MAE in coefficient units, not training residual error,
a confidence interval, or a bound on an individual prediction. These same folds select the
model, so this error can be optimistic; there is no independent final test set. More data and
an independent evaluation are needed before making accuracy claims.

Training is reproducible and takes a few seconds for 120 rows. The model approximates only
this solver's 320-cell-base, zero-angle, moving-road setup. The app shows a coverage message outside 80–320 km/h and hides estimates for drawn geometry,
still road, nonzero angle, other templates and 3D wind.
Different resolution settings can shift the live result: the estimate is still based on the 320-cell training runs. After the initial settling period, a short line compares the AI Cd with the live simulator Cd.
