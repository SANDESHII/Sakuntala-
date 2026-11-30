/**
 * Look-ahead leakage verification suite.
 * Scrambles all match results, shots, red cards, and odds on/after a cutoff date
 * and asserts that every fit, prediction, and pre-cutoff backtest result is identical.
 *
 * Run: npm run verify:leakage
 */
import * as Calibration from '../src/core/calibration';
import { runPrediction, runBacktest } from '../src/core/engine';
import { HistoricalMatch } from '../src/types';

let passes = 0;
let failures = 0;

function check(cond: boolean, name: string, detail?: string) {
  if (cond) {
    passes++;
    console.log(`PASS  ${name}${detail ? ` (${detail})` : ''}`);
  } else {
    failures++;
    console.error(`FAIL  ${name}${detail ? ` (${detail})` : ''}`);
  }
}

function buildDataset(): (HistoricalMatch & { season: string })[] {
  const teams = ['ARSENAL', 'CHELSEA', 'LIVERPOOL', 'MAN_CITY', 'TOTTENHAM', 'NEWCASTLE'];
  const startMs = Date.UTC(2024, 7, 10, 15, 0, 0); // 2024-08-10T15:00:00Z
  const matches: (HistoricalMatch & { season: string })[] = [];

  for (let day = 0; day < 110; day++) {
    const h = teams[day % teams.length];
    const a = teams[(day + 1 + (day % (teams.length - 1))) % teams.length];
    const kickoffMs = startMs + day * 24 * 60 * 60 * 1000;
    const kickoffIso = new Date(kickoffMs).toISOString();
    const hg = (day * 3 + 1) % 4;
    const ag = (day * 2 + 1) % 3;

    matches.push({
      home: h,
      away: a,
      homeGoals: hg,
      awayGoals: ag,
      homeShots: 8 + (day % 7),
      awayShots: 7 + (day % 6),
      homeShotsOnTarget: 3 + (day % 4),
      awayShotsOnTarget: 2 + (day % 4),
      hasRedCard: day % 11 === 0,
      date: kickoffIso,
      league: 'EPL',
      season: '2425',
      fileOpeningPrices: {
        over25: 1.9 + (day % 3) * 0.1,
        under25: 1.95 - (day % 3) * 0.05,
        over25NoVig: 1.98,
        under25NoVig: 2.02,
      },
      assumedTakenAt: new Date(kickoffMs - 24 * 60 * 60 * 1000).toISOString(),
      closingPrices: {
        over25: 1.85 + (day % 4) * 0.08,
        under25: 2.0 - (day % 4) * 0.05,
        over25NoVig: 1.93,
        under25NoVig: 2.07,
      },
      closedAt: kickoffIso,
    });
  }

  return matches;
}

function scrambleOnOrAfterCutoff(
  rows: (HistoricalMatch & { season: string })[],
  cutoffMs: number
): (HistoricalMatch & { season: string })[] {
  return rows.map((m, idx) => {
    const ts = new Date(m.date).getTime();
    if (ts < cutoffMs) return { ...m };

    return {
      ...m,
      homeGoals: 9 - (idx % 3),
      awayGoals: 7 - (idx % 2),
      homeShots: 35,
      awayShots: 30,
      homeShotsOnTarget: 22,
      awayShotsOnTarget: 19,
      hasRedCard: !m.hasRedCard,
      fileOpeningPrices: {
        over25: 1.15,
        under25: 6.5,
        over25NoVig: 1.18,
        under25NoVig: 6.6,
      },
      closingPrices: {
        over25: 1.12,
        under25: 7.0,
        over25NoVig: 1.14,
        under25NoVig: 7.2,
      },
    };
  });
}

async function main() {
  const original = buildDataset();
  const cutoffIso = '2024-10-15T15:00:00.000Z';
  const cutoffMs = new Date(cutoffIso).getTime();
  const scrambled = scrambleOnOrAfterCutoff(original, cutoffMs);

  // 1. Direct fitFromAPI comparison at cutoff (includes exact boundary match at cutoffIso)
  const fitOrig = await Calibration.fitFromAPI('EPL', cutoffIso, original);
  const fitScram = await Calibration.fitFromAPI('EPL', cutoffIso, scrambled);
  const fitMatch = JSON.stringify(fitOrig) === JSON.stringify(fitScram);
  check(
    fitMatch && (fitOrig.matchesUsed || 0) > 20 && (fitOrig.matchesUsed || 0) < original.length,
    '1. fitFromAPI ignores all matches/shots/red-cards on or after cutoff',
    `matchesUsed=${fitOrig.matchesUsed}`
  );

  // 2. runPrediction pre-cutoff & at-cutoff boundary predictions are identical
  const pairs: [string, string][] = [
    ['ARSENAL', 'CHELSEA'],
    ['LIVERPOOL', 'MAN_CITY'],
    ['TOTTENHAM', 'NEWCASTLE'],
    ['ARSENAL', 'UNKNOWN_CLUB'], // exercises fallback path with asOfDate
  ];
  let allPredMatch = true;
  for (const asOf of ['2024-10-01T00:00:00.000Z', cutoffIso]) {
    for (const [home, away] of pairs) {
      const p1 = await runPrediction(home, away, 'EPL', null, asOf, { EPL: original });
      const p2 = await runPrediction(home, away, 'EPL', null, asOf, { EPL: scrambled });
      if (JSON.stringify(p1) !== JSON.stringify(p2)) {
        allPredMatch = false;
      }
      if (p1.marketOdds !== null || p1.context.marketOdds.pinnacleOver25 !== null) {
        allPredMatch = false;
      }
    }
  }
  check(allPredMatch, '2. runPrediction with asOfDate is identical after post-cutoff scramble & uses no live odds');

  // 3. Walk-forward backtest matches strictly before cutoff day are bit-for-bit identical
  const cutoffDay = '2024-10-15';
  const btOrig = await runBacktest({
    leagues: ['EPL'],
    trainSeasons: ['2425'],
    evalSeasons: ['2425'],
    preloadedMatches: { EPL: original },
  });
  const btScram = await runBacktest({
    leagues: ['EPL'],
    trainSeasons: ['2425'],
    evalSeasons: ['2425'],
    preloadedMatches: { EPL: scrambled },
  });

  const preOrig = btOrig.matches.filter((m) => (m.date || '') < cutoffDay);
  const preScram = btScram.matches.filter((m) => (m.date || '') < cutoffDay);
  const backtestPreIdentical =
    preOrig.length > 10 &&
    preOrig.length === preScram.length &&
    JSON.stringify(preOrig) === JSON.stringify(preScram);

  check(
    backtestPreIdentical,
    '3. runBacktest pre-cutoff rows are identical when post-cutoff outcomes/shots/odds are scrambled',
    `preCutoffRows=${preOrig.length}`
  );

  // 4. Invalid asOfDate never leaks future data (fails safe to STATIC_PRIOR)
  const badFit = await Calibration.fitFromAPI('EPL', 'not-a-valid-date', original);
  check(
    badFit.matchesUsed === 0 && badFit.dataProvider === 'STATIC_PRIOR',
    '4. Invalid asOfDate fails safe to STATIC_PRIOR (0 matches used)'
  );

  console.log(`\nLeakage verification complete: ${passes} passed, ${failures} failed.`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
