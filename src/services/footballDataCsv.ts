import { HistoricalMatch } from '../types';
import { BACKTEST_CONFIG, ASSUMED_OPENING_LEAD_MS } from '../core/constants';
import { resolveTeam } from '../data/teamIds';
import { getRecentCsvSeasons } from '../data/utils';
import { logger } from './logger';
import { checkFetchedText, FetchCheckError } from './fetchCheck';
import { reserve, commit } from './callLedger';

export interface CsvHistoricalMatch extends HistoricalMatch {
  season: string;
}

const csvCache = new Map<string, { rows: CsvHistoricalMatch[]; ts: number }>();
const csvInFlight = new Map<string, Promise<CsvHistoricalMatch[]>>();
const CSV_TTL = 6 * 60 * 60 * 1000; // 6 hours

const OPENING_BOOK_PAIRS = [
  { over: 'P>2.5', under: 'P<2.5' },
  { over: 'B365>2.5', under: 'B365<2.5' },
  { over: 'Avg>2.5', under: 'Avg<2.5' },
  { over: 'Max>2.5', under: 'Max<2.5' },
] as const;

const CLOSING_BOOK_PAIRS = [
  { over: 'PC>2.5', under: 'PC<2.5' },
  { over: 'PSC>2.5', under: 'PSC<2.5' },
  { over: 'B365C>2.5', under: 'B365C<2.5' },
  { over: 'AvgC>2.5', under: 'AvgC<2.5' },
  { over: 'MaxC>2.5', under: 'MaxC<2.5' },
] as const;

const MATCHED_BOOKMAKER_PAIRS = [
  { openOver: 'P>2.5', openUnder: 'P<2.5', closeOver: 'PC>2.5', closeUnder: 'PC<2.5' },
  { openOver: 'P>2.5', openUnder: 'P<2.5', closeOver: 'PSC>2.5', closeUnder: 'PSC<2.5' },
  { openOver: 'B365>2.5', openUnder: 'B365<2.5', closeOver: 'B365C>2.5', closeUnder: 'B365C<2.5' },
  { openOver: 'Avg>2.5', openUnder: 'Avg<2.5', closeOver: 'AvgC>2.5', closeUnder: 'AvgC<2.5' },
  { openOver: 'Max>2.5', openUnder: 'Max<2.5', closeOver: 'MaxC>2.5', closeUnder: 'MaxC<2.5' },
] as const;

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function parseFootballDataDate(dateStr: string, timeStr?: string): string | null {
  const parts = dateStr.trim().split('/');
  if (parts.length !== 3) return null;
  const day = Number(parts[0]);
  const month = Number(parts[1]);
  const yearRaw = Number(parts[2]);
  if (!Number.isInteger(day) || !Number.isInteger(month) || !Number.isInteger(yearRaw)) return null;

  const year = parts[2].trim().length === 2 ? (yearRaw <= 50 ? 2000 + yearRaw : 1900 + yearRaw) : yearRaw;

  let hh = 0;
  let mm = 0;
  if (timeStr && /^\d{1,2}:\d{2}$/.test(timeStr.trim())) {
    const [hStr, mStr] = timeStr.trim().split(':');
    const hNum = Number(hStr);
    const mNum = Number(mStr);
    if (hNum >= 0 && hNum <= 23 && mNum >= 0 && mNum <= 59) {
      hh = hNum;
      mm = mNum;
    }
  }

  const dt = new Date(Date.UTC(year, month - 1, day, hh, mm, 0));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt.toISOString();
}

function readValidPrice(
  row: string[],
  headerIndex: Map<string, number>,
  col: string
): number | undefined {
  const idx = headerIndex.get(col);
  if (idx === undefined || idx >= row.length) return undefined;
  const raw = row[idx];
  if (!raw) return undefined;
  const val = Number(raw);
  return Number.isFinite(val) && val > 1.0 ? val : undefined;
}

function pickTwoWayPair(
  row: string[],
  headerIndex: Map<string, number>,
  pairs: readonly { over: string; under: string }[]
): { over?: number; under?: number } {
  for (const pair of pairs) {
    const over = readValidPrice(row, headerIndex, pair.over);
    const under = readValidPrice(row, headerIndex, pair.under);
    if (over && under) return { over, under };
  }
  return {};
}

/**
 * Parse a football-data.co.uk CSV text by header name into canonical HistoricalMatch rows.
 */
export function parseFootballDataCsv(
  csvText: string,
  league: string,
  season: string
): CsvHistoricalMatch[] {
  const cleaned = csvText.replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const headers = parseCsvLine(lines[0]);
  const headerIndex = new Map<string, number>();
  headers.forEach((h, i) => {
    const key = h.trim();
    if (key && !headerIndex.has(key)) headerIndex.set(key, i);
  });

  const getField = (row: string[], col: string): string => {
    const idx = headerIndex.get(col);
    return idx !== undefined && idx < row.length ? row[idx] : '';
  };

  const leagueKey = league.toUpperCase().replace(/ /g, '_');
  const matches: CsvHistoricalMatch[] = [];

  for (let i = 1; i < lines.length; i++) {
    const row = parseCsvLine(lines[i]);
    if (row.length < 4) continue;

    const dateIso = parseFootballDataDate(getField(row, 'Date'), getField(row, 'Time'));
    const homeRaw = getField(row, 'HomeTeam');
    const awayRaw = getField(row, 'AwayTeam');
    const fthgRaw = getField(row, 'FTHG');
    const ftagRaw = getField(row, 'FTAG');

    if (!dateIso || !homeRaw || !awayRaw) continue;
    if (!/^\d+$/.test(fthgRaw) || !/^\d+$/.test(ftagRaw)) continue;

    const homeGoals = Number(fthgRaw);
    const awayGoals = Number(ftagRaw);
    const home = resolveTeam(homeRaw).id;
    const away = resolveTeam(awayRaw).id;

    const hsRaw = getField(row, 'HS');
    const asRaw = getField(row, 'AS');
    const hstRaw = getField(row, 'HST');
    const astRaw = getField(row, 'AST');
    const hrRaw = getField(row, 'HR');
    const arRaw = getField(row, 'AR');
    const homeShots = /^\d+$/.test(hsRaw) ? Number(hsRaw) : undefined;
    const awayShots = /^\d+$/.test(asRaw) ? Number(asRaw) : undefined;
    const homeShotsOnTarget = /^\d+$/.test(hstRaw) ? Number(hstRaw) : undefined;
    const awayShotsOnTarget = /^\d+$/.test(astRaw) ? Number(astRaw) : undefined;
    const hasRedCard =
      (/^\d+$/.test(hrRaw) && Number(hrRaw) > 0) ||
      (/^\d+$/.test(arRaw) && Number(arRaw) > 0);

    let openOver: number | undefined;
    let openUnder: number | undefined;
    let closeOver: number | undefined;
    let closeUnder: number | undefined;
    let benchmarkBook: string | undefined;

    for (const pair of MATCHED_BOOKMAKER_PAIRS) {
      const oo = readValidPrice(row, headerIndex, pair.openOver);
      const ou = readValidPrice(row, headerIndex, pair.openUnder);
      const co = readValidPrice(row, headerIndex, pair.closeOver);
      const cu = readValidPrice(row, headerIndex, pair.closeUnder);
      if (oo && ou && co && cu) {
        openOver = oo;
        openUnder = ou;
        closeOver = co;
        closeUnder = cu;
        benchmarkBook = pair.closeOver;
        break;
      }
    }

    if (!openOver || !openUnder) {
      const fallbackOpen = pickTwoWayPair(row, headerIndex, OPENING_BOOK_PAIRS);
      openOver = fallbackOpen.over;
      openUnder = fallbackOpen.under;
    }

    if (!closeOver || !closeUnder) {
      const fallbackClose = pickTwoWayPair(row, headerIndex, CLOSING_BOOK_PAIRS);
      closeOver = fallbackClose.over;
      closeUnder = fallbackClose.under;
    }

    const kickoffMs = new Date(dateIso).getTime();
    const match: CsvHistoricalMatch = {
      home,
      away,
      homeGoals,
      awayGoals,
      ...(homeShots !== undefined ? { homeShots } : {}),
      ...(awayShots !== undefined ? { awayShots } : {}),
      ...(homeShotsOnTarget !== undefined ? { homeShotsOnTarget } : {}),
      ...(awayShotsOnTarget !== undefined ? { awayShotsOnTarget } : {}),
      ...(hasRedCard ? { hasRedCard: true } : {}),
      date: dateIso,
      league: leagueKey,
      season,
      closingPrices: null,
      ...(benchmarkBook ? { benchmarkBook } : {}),
    };

    if (openOver && openUnder) {
      match.fileOpeningPrices = {
        over25: openOver,
        under25: openUnder,
        over25NoVig: 1 + openOver / openUnder,
        under25NoVig: 1 + openUnder / openOver,
      };
      // football-data.co.uk CSVs do not record when opening odds were quoted; this timestamp is assumed.
      match.assumedTakenAt = new Date(kickoffMs - ASSUMED_OPENING_LEAD_MS).toISOString();
    }

    if (closeOver && closeUnder) {
      match.closingPrices = {
        over25: closeOver,
        under25: closeUnder,
        over25NoVig: 1 + closeOver / closeUnder,
        under25NoVig: 1 + closeUnder / closeOver,
      };
      match.closedAt = dateIso;
    }

    matches.push(match);
  }

  return matches;
}

async function fetchCsvWithRetry(
  url: string,
  retries: number = BACKTEST_CONFIG.CSV_RETRIES,
  timeoutMs: number = BACKTEST_CONFIG.CSV_TIMEOUT_MS
): Promise<string> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    // Every file download is a call against the source's allowance. Football-data asks for
    // at most two automated sessions a week, so this is the only place that can enforce it.
    const reservation = await reserve('football-data', 'football-data-csv', 1, { purpose: `GET ${url}` });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'AlphaTerminal-Backtest/1.0' },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500;
        const err = new Error(`HTTP ${res.status} downloading ${url}`);
        if (!retryable) throw err;
        lastError = err;
        if (attempt < retries) {
          logger.warn('footballDataCsv', `Retry ${attempt + 1}/${retries} for ${url}: ${err.message}`);
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        throw err;
      }

      const text = await res.text();
      // A 200 is not proof the file arrived. Blocked, consent-walled and empty
      // responses all answer 200 with HTML, and parsing one of those used to look
      // exactly like a season with no matches. Stop loudly instead.
      checkFetchedText(text, {
        url,
        expected: ['HomeTeam', 'FTHG', 'FTAG', 'Date'],
        requireAll: true,
        minLength: 200,
      });

      return text;
    } catch (err: unknown) {
      clearTimeout(timer);
      lastError = err instanceof Error ? err : new Error(String(err));
      // A failed content check is final: the same block will answer the same way.
      if (err instanceof FetchCheckError) break;
      const isHttpPermanent = /^HTTP 4\d\d\b/.test(lastError.message) && !lastError.message.startsWith('HTTP 429');
      if (isHttpPermanent || attempt >= retries) {
        break;
      }
      logger.warn('footballDataCsv', `Retry ${attempt + 1}/${retries} for ${url}: ${lastError.message}`);
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    } finally {
      await commit(reservation, { calls: 1, readAt: new Date() });
    }
  }

  throw new Error(`[CSV Download Failed] ${url}: ${lastError?.message || 'Unknown error'}`);
}

export async function fetchLeagueSeasonCsv(league: string, season: string): Promise<CsvHistoricalMatch[]> {
  const leagueKey = league.toUpperCase().replace(/ /g, '_');
  const division = BACKTEST_CONFIG.DIVISION_MAP[leagueKey];
  if (!division) {
    throw new Error(`Unsupported league for football-data.co.uk CSV: ${league}`);
  }

  const cacheKey = `${season}_${division}`;
  const cached = csvCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CSV_TTL) return cached.rows;

  const pending = csvInFlight.get(cacheKey);
  if (pending) return pending;

  const url = `${BACKTEST_CONFIG.CSV_BASE_URL}/${season}/${division}.csv`;
  const job = (async () => {
    const csvText = await fetchCsvWithRetry(url);
    const parsed = parseFootballDataCsv(csvText, leagueKey, season);

    if (parsed.length === 0) {
      throw new Error(`[CSV Parse Error] Zero completed matches parsed from ${url}`);
    }

    csvCache.set(cacheKey, { rows: parsed, ts: Date.now() });
    return parsed;
  })().finally(() => {
    csvInFlight.delete(cacheKey);
  });

  csvInFlight.set(cacheKey, job);
  return job;
}

function dedupeAndSortMatches(rows: CsvHistoricalMatch[]): CsvHistoricalMatch[] {
  const seen = new Map<string, CsvHistoricalMatch>();
  for (const row of rows) {
    const key = `${row.date.slice(0, 10)}|${row.home}|${row.away}`;
    seen.set(key, row);
  }
  return Array.from(seen.values()).sort(
    (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
  );
}

/**
 * Load recent historical match CSVs for a single league (rolling 5 seasons) for MLE fitting.
 * Gracefully degrades if any individual season is unavailable.
 */
export async function loadRecentLeagueCsvMatches(league: string): Promise<CsvHistoricalMatch[]> {
  const leagueKey = league.toUpperCase().replace(/ /g, '_');
  if (!BACKTEST_CONFIG.DIVISION_MAP[leagueKey]) return [];

  const candidateSeasons = getRecentCsvSeasons(5, leagueKey);
  const settled = await Promise.allSettled(
    candidateSeasons.map((s) => fetchLeagueSeasonCsv(leagueKey, s))
  );

  const combined: CsvHistoricalMatch[] = [];
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    if (res.status === 'fulfilled') {
      combined.push(...res.value);
    } else {
      logger.warn(
        'loadRecentLeagueCsvMatches',
        `Skipping unavailable ${leagueKey} season ${candidateSeasons[i]}: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`
      );
    }
  }

  return dedupeAndSortMatches(combined);
}

export async function loadBacktestDataset(
  seasons: readonly string[],
  leagues: readonly string[]
): Promise<{
  matchesByLeague: Record<string, CsvHistoricalMatch[]>;
  matchesDownloaded: number;
}> {
  const matchesByLeague: Record<string, CsvHistoricalMatch[]> = {};
  const jobs: Array<{ league: string; season: string; promise: Promise<CsvHistoricalMatch[]> }> = [];

  for (const league of leagues) {
    matchesByLeague[league] = [];
    for (const season of seasons) {
      jobs.push({
        league,
        season,
        promise: fetchLeagueSeasonCsv(league, season),
      });
    }
  }

  const settled = await Promise.allSettled(jobs.map((j) => j.promise));
  let matchesDownloaded = 0;

  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    const { league, season } = jobs[i];
    if (res.status === 'fulfilled') {
      matchesByLeague[league].push(...res.value);
    } else {
      logger.warn(
        'loadBacktestDataset',
        `Skipping ${league} ${season}: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`
      );
    }
  }

  for (const league of leagues) {
    matchesByLeague[league] = dedupeAndSortMatches(matchesByLeague[league]);
    matchesDownloaded += matchesByLeague[league].length;
  }

  if (matchesDownloaded === 0) {
    throw new Error('[Backtest Dataset] Unable to download any historical season CSVs.');
  }

  return { matchesByLeague, matchesDownloaded };
}
