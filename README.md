# Quantitative Football AI

A Dixon-Coles football probability model for Europe's five biggest leagues. It fits team strength from historical results and shot data, derives 1X2, Over/Under and BTTS probabilities, and tests itself walk-forward against closing bookmaker prices.

**The honest result: on the last full run the model's probabilities were slightly worse than the closing market's, and betting the signals it generated produced no proven profit.**

## Current result

Last full walk-forward run: 18 December 2026, commit `4d50ee5`. The full output is in [`docs/baseline_backtest.json`](docs/baseline_backtest.json), and its `meta` block records the run date, the commit and the match counts.

| Measure | Value |
| --- | --- |
| Matches evaluated | 4,209 (of 7,787 downloaded) |
| Model Brier score, Over 2.5 | 0.2417 |
| Closing market Brier, same matches | 0.2368 |
| Model minus market | +0.0049 (model is worse; lower is better) |
| Bets placed by the model's own signals | 174 |
| P&L / yield | +2.48 units / +0.59% |
| Average CLV | +0.22% (95% CI -1.16% to +1.59%) |
| ROI 95% confidence interval | -18.1% to +19.3% |
| Max drawdown | 49.06 units |
| Over 2.5 hit rate | 50.0% |
| Under 2.5 hit rate | 39.2% |

The backtest computes its own verdict from three conditions: a Brier score better than the market, a positive average CLV, and a 95% confidence interval on ROI that stays above zero. On this run the verdict is **INCONCLUSIVE**: the model is behind the market on Brier while average CLV came out marginally positive, which the rule reads as too noisy to call. The baseline committed before this run (170 bets, average CLV -0.04%) came out **NO_EDGE**. Both mean the same thing to a user: nothing here is proven.

Same run, by league:

| League | Matches | Bets | Yield | Brier |
| --- | --- | --- | --- | --- |
| EPL | 910 | 33 | +16.3% | 0.2450 |
| La Liga | 922 | 68 | -29.7% | 0.2401 |
| Bundesliga | 729 | 30 | +19.5% | 0.2281 |
| Serie A | 910 | 26 | +35.0% | 0.2495 |
| Ligue 1 | 738 | 17 | +5.5% | 0.2434 |

Those are small bet counts with a wide interval. Read the spread as noise, not as four leagues with an edge.

## What this does not do (yet)

- **It does not beat the closing market.** Over the full test the model's probabilities are worse than the closing prices on the same matches.
- **It has no proven profit.** 174 bets with a 95% ROI interval from -18% to +19% is consistent with luck.
- **Only Over/Under 2.5 is tested against prices.** The 1X2, Over/Under 1.5 and 3.5, and BTTS probabilities are produced and checked for internal consistency, but no historical price test backs them.
- **One xG blend weight serves every market.** `XG_BLEND_WEIGHT = 0.6` applies to all of them, and totals and 1X2 do not want the same weight.
- **No team news, lineups, injuries or referee data.** It is a results-and-shots model.
- **The static team table is undated.** `TEAM_STATS` in `src/core/constants.ts` is a hand-written snapshot from roughly the 2024-25 season. It is used only as a live fallback when there is too little history, and never in backtests or past-date predictions.
- **Live data is optional.** The two API keys add live fixtures and live odds. Without them the model still fits from CSV history and you type the odds yourself.
- **The free data is not licensed for commercial use.** See [Data and terms](#data-and-terms).
- **It is not betting advice, and it places no bets.**

## How to run the checks

```bash
npm install
npm run typecheck
npm run verify:math
npm run verify:fit
npm run verify:leakage
```

`npm run verify:all` runs the four checks above in order. All of them pass on commit `4d50ee5`.

- `typecheck`: TypeScript compile check over the app, the server and the scripts.
- `verify:math`: the offline maths suite, 15 checks. Poisson PMF against a Lanczos log-gamma reference, the Dixon-Coles tau correction, the score matrix against a K=50 reference, derived-market identities and monotonicity, analytic MLE gradients against central finite differences, and the posterior/edge/Kelly chain end to end.
- `verify:fit`: builds a synthetic league with known team strengths and fails if the optimizer squashes them toward average.
- `verify:leakage`: scrambles every result, shot count, red card and price on or after a cutoff date, then asserts that the fit, the past-date predictions and the backtest rows before the cutoff are bit-for-bit identical. This is the check that shows the model cannot see the future.

## How the baseline is made

1. `npm run baseline` runs the walk-forward backtest over the configured seasons and leagues and writes `docs/baseline_backtest.json`.
2. The `meta` block at the top of that file stamps the run date, the git commit and the matches downloaded and evaluated, so every number in this README traces back to one run.
3. Commit the regenerated file together with any model change, so the README numbers and the JSON stay in step.

## Run the app

- Node >= 20.
- `npm install`
- Optional: copy `.env.example` to `.env` and fill in `API_FOOTBALL_KEY` and/or `ODDS_API_KEY`. **Both keys are optional.** With no keys, `/api/health` reports `DEGRADED`, the model fits from football-data.co.uk CSVs, and the UI asks you to type the bookmaker odds.
- `npm run dev`, then open the printed URL. `npm run build` produces a production bundle.

## Model constants

All of these live in `src/core/constants.ts`.

| Constant | Value | What it does |
| --- | --- | --- |
| `REG_LAMBDA` | 0.5 | L2 shrinkage on team strengths in the MLE fit |
| `TIME_DECAY_PHI` | 0.0065 / 3.5 (about 0.001857 per day) | Exponential time decay on older matches |
| `XG_BLEND_WEIGHT` | 0.6 | Share of shot-based xG blended into goals when shot data exists |
| `DEFAULT_RHO` | -0.13 | Dixon-Coles low-score correlation |
| `BASE_GOALS` | 1.35 | Baseline goals per team before strength adjustment |
| `HOME_ADVANTAGE_WEIGHT` | 0.5 | Weight on the league home-advantage term |
| `PROB_TEMPERATURE` | 0.87 | Temperature applied to 1X2 probabilities |
| `BAYESIAN_MODEL_WEIGHT` | 0.45 | 45% model / 55% no-vig market prior when both sides are quoted |
| `EDGE_THRESHOLD` | 0.03 | Minimum edge before a signal is emitted |
| `KELLY_FRACTION` / `MAX_KELLY_STAKE` | 0.35 / 0.05 | Fractional Kelly, capped at 5% of bankroll |
| `DEFAULT_FIT_ITERATIONS` / `DEFAULT_LEARNING_RATE` | 2000 / 0.15 | Gradient-ascent MLE settings |

Backtest window, from `BACKTEST_CONFIG`: training seasons `2223`, `2324`, `2425`; evaluation seasons `2425`, `2526`, `2627`; leagues EPL, La Liga, Bundesliga, Serie A, Ligue 1. Live fitting uses the five most recent CSV seasons per league.

## API endpoints

- `GET /api/health`: data provider health. Reports `DEGRADED` when the optional keys are missing.
- `GET /api/teams?league=EPL`: canonical team registry for a league.
- `GET /api/ratings?league=EPL`: fitted Dixon-Coles attack and defence multipliers.
- `GET /api/fixtures?league=EPL`: upcoming fixtures (needs `API_FOOTBALL_KEY`).
- `POST /api/predict`: match prediction (`homeTeam`, `awayTeam`, `league`, optional `asOfDate`).
- `GET /api/backtest`: walk-forward backtest summary, equity curve and league breakdown.

## Data and terms

Results, shots and prices come from [football-data.co.uk](https://www.football-data.co.uk/) (Football-Data, Joseph Buchdahl). Please credit Football-Data as the source of the results and odds data wherever you show numbers derived from it.

Football-Data's own [fair data usage policy](https://www.football-data.co.uk/contact.php) states that the free files are intended for private individuals for personal betting and/or academic research only, by manual download or light automated download of at most twice per week. Building your own private, non-commercial tools on the files is fine and needs no permission. It is not intended for commercial use or for AI training, and commercial permission requests get no reply and should be assumed refused; for anything beyond personal or academic use, Football-Data points to a paid subscription from TheStatsAPI.

What that means for this repo:

- Running the backtest downloads 25 season files (five leagues across five seasons). Keep runs to at most twice a week.
- Using this repo for your own research or private analysis is within the policy. Selling signals or probabilities built on this data is not, and needs a licensed feed first.
- The two optional live APIs (API-Football, The Odds API) have their own terms and their own free tiers.

## Licence

Two options are provided. Keep the one you want, rename it to `LICENSE`, and delete the other:

- [`LICENSE-MIT`](LICENSE-MIT): anyone may use, copy, modify and redistribute the code, with attribution, and with no warranty.
- [`LICENSE-ALL-RIGHTS-RESERVED`](LICENSE-ALL-RIGHTS-RESERVED): all rights reserved, source available for viewing and evaluation only. Use this while the model is meant to stay private and you are deciding on a company structure.

The data is not covered by either licence. It stays under Football-Data's terms above.
