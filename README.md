# Quantitative Football AI

A Dixon-Coles football probability model for Europe's five biggest leagues. It fits team strength from historical results and shot data, derives 1X2, Over/Under and BTTS probabilities, and tests itself walk-forward against closing bookmaker prices.

**The honest result: on the last full run the model's probabilities were slightly worse than the closing market's, and betting the signals it generated produced no proven profit.**

## Current result

The numbers below are read directly from [`docs/baseline_backtest.json`](docs/baseline_backtest.json) as it is committed in this repository. That file carries no run stamp: it has no `meta` block, so the date and the commit of the run it records are not stored in it.

| Measure | Value |
| --- | --- |
| Matches evaluated | 4,052 (of 7,630 downloaded) |
| Model Brier score, Over 2.5 | 0.2423 |
| Closing market Brier, same matches | 0.2373 |
| Model minus market | +0.0050 (model is worse; lower is better) |
| Bets placed by the model's own signals | 170 |
| P&L / yield | +14.77 units / +3.76% |
| Average CLV | -0.04% (95% CI -1.39% to +1.32%) |
| ROI 95% confidence interval | -15.9% to +23.4% |
| Max drawdown | 34.08 units |
| Over 2.5 hit rate | 53.8% |
| Under 2.5 hit rate | 38.2% |

The backtest computes its own verdict from six conditions: a Brier score better than the market, a positive average CLV, a 95% confidence interval on ROI that stays above zero, at least 100 matches evaluated, at least 400 bets placed, and a season-clustered t outside plus or minus 2. On this run the verdict is **NO_EDGE**, failing three of them: the model is behind the market on Brier (+0.0050), average CLV is negative (-0.04%), and the ROI interval crosses zero.

The 400-bet condition is worth reading carefully, because it is not a formality. This run placed 170 bets from 4,052 matches, about four per cent. Reaching 400 at that rate needs roughly 9,700 matches. So at the current bet rate the verdict cannot return **PROMISING** within a season, whatever the model does. Treat it as a description of this run, not as a test that could be passed.

A later walk-forward run was reported in conversation on 18 December 2026, at commit `4d50ee5`. Its output was never committed to this repository, so its numbers are not quoted here and the table above does not describe it. `npm run baseline` writes a `meta` block with the run date, commit and match counts; the committed file predates that. Regenerating and committing it is the only way this table can describe a newer run.

Same run, by league, again read from the committed file:

| League | Matches | Bets | Yield | Brier |
| --- | --- | --- | --- | --- |
| EPL | 870 | 27 | +32.8% | 0.2455 |
| La Liga | 889 | 72 | -32.6% | 0.2413 |
| Bundesliga | 702 | 28 | +12.6% | 0.2290 |
| Serie A | 880 | 26 | +45.9% | 0.2500 |
| Ligue 1 | 711 | 17 | +36.7% | 0.2433 |

Those are small bet counts with a wide interval. Read the spread as noise, not as four leagues with an edge.

## What this does not do (yet)

- **It does not beat the closing market.** Over the full test the model's probabilities are worse than the closing prices on the same matches.
- **It has no proven profit.** 174 bets with a 95% ROI interval from -18% to +19% is consistent with luck.
- **Only Over/Under 2.5 is tested against prices.** The 1X2, Over/Under 1.5 and 3.5, and BTTS probabilities are produced and checked for internal consistency, but no historical price test backs them.
- **One xG blend weight serves every market.** `XG_BLEND_WEIGHT = 0.6` applies to all of them, and totals and 1X2 do not want the same weight.
- **No team news, lineups, injuries or referee data.** It is a results-and-shots model.
- **The static team table is undated.** `TEAM_STATS` in `src/core/constants.ts` is a hand-written snapshot from roughly the 2024-25 season. It is used only as a live fallback when there is too little history, and never in backtests or past-date predictions.
- **Live data is optional.** The two API keys add live fixtures and live odds. Without them the model still fits from CSV history and you type the odds yourself.
- **The live fit can be goals-only without saying so in the old code.** The shot blend needs shots on target, and API-Football fixtures carry goals and nothing else. When the CSV history is unavailable and the fit falls back to those fixtures, `XG_BLEND_WEIGHT` has nothing to blend and the model that runs is not the model the backtest measured. Every prediction now reports `shotBlendMatches` and `shotBlendCoverage` in its diagnostics, and the fit logs a warning when this happens. A zero coverage figure means a goals-only fit.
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

### The call ledger

Every provider request is reserved from one ledger before it is made, and written back with the time it was read (`src/services/callLedger.ts`). A request that would take a source below its remaining allowance fails closed, before it sends anything, with a `QuotaExceeded` naming the source, the calls wanted, the calls available and when the window clears.

- Budgets live in one place, `SOURCE_BUDGETS`: 100 calls a day for API-Football, 50 a day for The Odds API, and 50 files a rolling week for football-data.co.uk, which is two full backtest runs and matches the twice-weekly allowance in its terms.
- Windows roll: a call counts for a day or a week from the time it was read, not from midnight, and the count survives a restart because it is written to disk.
- Set `CALL_LEDGER_PATH` to keep the ledger on disk. Without it the ledger is in memory, which is what the browser build uses and what the old counter always did.
- `GET /api/health` returns the ledger: used, reserved, available and per-job totals for each source.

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

- `GET /api/health`: data provider health, plus the call ledger (used, reserved and available per source). Reports `DEGRADED` when the optional keys are missing.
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

The code in this repository is mine. You are welcome to read it, and to check any claim I make about how the forecasts are produced. Reading it is not permission to copy it, reuse it, or ship it in your own product. The forecasts and the record they sit in are published so they can be checked, not so they can be resold.
