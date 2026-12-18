/**
 * Reproducible baseline run.
 *
 * Runs the walk-forward backtest over the configured seasons and leagues and
 * writes the full result to docs/baseline_backtest.json, with the run date,
 * the git commit and the match counts stamped in under `meta`.
 *
 * Run: npm run baseline
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBacktest } from '../src/core/engine';
import { BACKTEST_CONFIG } from '../src/core/constants';

function gitCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

async function main() {
  const generatedAt = new Date().toISOString();
  const summary = await runBacktest();

  const meta = {
    generatedAt,
    commit: gitCommit(),
    node: process.version,
    trainSeasons: [...BACKTEST_CONFIG.TRAIN_SEASONS],
    evalSeasons: [...BACKTEST_CONFIG.EVAL_SEASONS],
    leagues: [...BACKTEST_CONFIG.LEAGUES],
    matchesDownloaded: summary.dataLineage.matchesDownloaded,
    matchesEvaluated: summary.dataLineage.matchesEvaluated,
    betsPlaced: summary.totalMatches,
  };

  const outPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    'docs',
    'baseline_backtest.json'
  );
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify({ meta, ...summary }, null, 2)}\n`);

  const market = summary.marketBrier === null ? 'n/a' : summary.marketBrier.toFixed(4);
  const diff = summary.brierVsMarket === null ? 'n/a' : summary.brierVsMarket.toFixed(4);

  console.log(`Baseline written to ${outPath}`);
  console.log(`commit: ${meta.commit}`);
  console.log(`matches: ${meta.matchesEvaluated} evaluated of ${meta.matchesDownloaded} downloaded`);
  console.log(`brier: ${summary.brierScore.toFixed(4)} | market: ${market} | model - market: ${diff}`);
  console.log(
    `bets: ${summary.totalMatches} | yield: ${summary.totalYield.toFixed(2)}% | avg CLV: ${summary.avgClv.toFixed(2)}% | ROI 95% CI low: ${summary.roi95CI.low.toFixed(2)}%`
  );
  console.log(
    `verdict: ${summary.verdict.status}${
      summary.verdict.failingConditions.length
        ? ` (${summary.verdict.failingConditions.join('; ')})`
        : ''
    }`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
