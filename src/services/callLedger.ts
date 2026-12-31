/**
 * One clock, one budget.
 *
 * Every provider request is reserved from a single ledger before it is made, and the
 * result is written back with the time it was read. A job that would take a source
 * below its remaining allowance fails closed before it spends anything, so a partial
 * run can never be mistaken for a complete one.
 *
 * Why this exists: the old counter (a Map inside freeDataService) reset on every
 * process restart, counted per calendar day rather than per rolling window, burned a
 * call per retry attempt, and was bypassed entirely by the CSV downloader. Two jobs
 * sharing a source could therefore spend each other's allowance, and the count was
 * lost whenever the server restarted.
 *
 * Storage: a JSON file when CALL_LEDGER_PATH is set and the runtime has fs, otherwise
 * in memory. In the browser there is no shared process, so memory is the honest place
 * for it; on the server set CALL_LEDGER_PATH so the count survives a restart.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface SourceBudget {
  /** Calls allowed per rolling window. */
  limit: number;
  /** Window length in milliseconds, measured back from now, not from midnight. */
  windowMs: number;
  /**
   * A share of the limit that one named job must always be able to reach. Any other job
   * at a numerically higher priority number may not spend into it. The named job itself
   * is never blocked by its own floor.
   */
  floor?: { job: string; calls: number; priority: number };
}

/**
 * The budgets the code assumes. They live here, in one place, so a source's limit is a
 * property of the source rather than a number scattered through the fetch paths.
 */
export const SOURCE_BUDGETS: Record<string, SourceBudget> = {
  'api-football': { limit: 100, windowMs: DAY_MS },
  'the-odds-api': { limit: 50, windowMs: DAY_MS },
  // Football-data's terms allow a light automated download at most twice a week. A full
  // backtest is 25 season files, so 50 files per rolling week is exactly two runs.
  'football-data': { limit: 50, windowMs: 7 * DAY_MS },
};

export interface LedgerEntry {
  seq: number;
  source: string;
  job: string;
  calls: number;
  purpose: string;
  /** When the data was read, from the caller's clock. */
  read_at: string;
  recorded_at: string;
}

interface Reservation {
  id: string;
  source: string;
  job: string;
  calls: number;
  purpose: string;
  priority: number;
  created_at: string;
  expires_at: string;
}

export interface LedgerState {
  seq: number;
  entries: LedgerEntry[];
  reservations: Record<string, Reservation>;
}

export interface LedgerStatus {
  now: string;
  sources: Record<
    string,
    {
      limit: number;
      window_ms: number;
      used: number;
      reserved: number;
      available: number;
      by_job: Record<string, number>;
      clears_at: string | null;
    }
  >;
}

export class QuotaExceeded extends Error {
  readonly source: string;
  readonly job: string;
  readonly wanted: number;
  readonly available: number;
  readonly clearsAt: string | null;

  constructor(source: string, job: string, wanted: number, available: number, clearsAt: string | null) {
    super(
      `${source}: ${job} asked for ${wanted} call(s), ${available} available before the protected floor` +
        (clearsAt ? ` (window starts clearing at ${clearsAt})` : '')
    );
    this.name = 'QuotaExceeded';
    this.source = source;
    this.job = job;
    this.wanted = wanted;
    this.available = available;
    this.clearsAt = clearsAt;
  }
}

function emptyState(): LedgerState {
  return { seq: 0, entries: [], reservations: {} };
}

interface Store {
  read(): Promise<LedgerState>;
  write(state: LedgerState): Promise<void>;
  /** Serialise a read-modify-write. In-process it is a promise chain; on disk it is a directory lock. */
  lock<T>(fn: () => Promise<T>): Promise<T>;
}

function memoryStore(): Store {
  let state = emptyState();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    async read() {
      return state;
    },
    async write(next) {
      state = next;
    },
    lock(fn) {
      const run = chain.then(fn, fn);
      chain = run.catch(() => undefined);
      return run;
    },
  };
}

/** The slice of node:fs/promises this file uses, typed locally so the browser build needs no node types. */
interface FsLike {
  readFile(path: string, encoding: string): Promise<string>;
  writeFile(path: string, data: string, encoding: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  stat(path: string): Promise<{ mtimeMs: number }>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
}

interface ErrnoLike {
  code?: string;
}

function fileStore(path: string): Store {
  const lockDir = `${path}.lock`;
  const staleMs = 30_000;
  let fs: FsLike | null = null;

  const load = async (): Promise<FsLike> => {
    if (!fs) {
      // Built at runtime so a browser bundle never tries to resolve a node built-in.
      const spec = 'node:' + 'fs/promises';
      fs = (await import(/* @vite-ignore */ spec)) as unknown as FsLike;
    }
    return fs;
  };

  return {
    async read() {
      const f = await load();
      try {
        const raw = await f.readFile(path, 'utf8');
        const parsed = JSON.parse(raw) as LedgerState;
        if (!parsed || !Array.isArray(parsed.entries) || typeof parsed.reservations !== 'object') {
          throw new Error(`[callLedger] ${path} is not a ledger: expected entries[] and reservations{}`);
        }
        return parsed;
      } catch (err) {
        if ((err as ErrnoLike).code === 'ENOENT') return emptyState();
        throw err;
      }
    },
    async write(state) {
      const f = await load();
      const tmp = `${path}.tmp`;
      await f.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await f.rename(tmp, path);
    },
    async lock<T>(fn: () => Promise<T>): Promise<T> {
      const f = await load();
      const deadline = Date.now() + 5_000;
      for (;;) {
        try {
          await f.mkdir(lockDir);
          break;
        } catch (err) {
          if ((err as ErrnoLike).code !== 'EEXIST') throw err;
          try {
            const info = await f.stat(lockDir);
            if (Date.now() - info.mtimeMs > staleMs) {
              await f.rm(lockDir, { recursive: true, force: true });
              continue;
            }
          } catch {
            continue; // lock vanished between the two calls
          }
          if (Date.now() > deadline) throw new Error(`[callLedger] lock held: ${lockDir}`);
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      try {
        return await fn();
      } finally {
        await f.rm(lockDir, { recursive: true, force: true });
      }
    },
  };
}

let store: Store | null = null;
let budgets: Record<string, SourceBudget> = { ...SOURCE_BUDGETS };

/** Read CALL_LEDGER_PATH without assuming a node type environment. */
function envPath(): string | null {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.CALL_LEDGER_PATH ?? null;
}

function getStore(): Store {
  if (store) return store;
  const path = envPath();
  store = path ? fileStore(path) : memoryStore();
  return store;
}

/** Replace the budgets or the store. Tests use this; production reads the defaults. */
export function configureLedger(options: { budgets?: Record<string, SourceBudget>; path?: string | null }): void {
  if (options.budgets) budgets = { ...options.budgets };
  if (options.path !== undefined) {
    store = options.path ? fileStore(options.path) : memoryStore();
  }
}

function budgetFor(source: string): SourceBudget {
  return budgets[source] ?? { limit: 1000, windowMs: DAY_MS };
}

function withinWindow(entry: LedgerEntry, now: number, windowMs: number): boolean {
  return Date.parse(entry.read_at) > now - windowMs;
}

function usedInWindow(state: LedgerState, source: string, now: number, windowMs: number): number {
  return state.entries
    .filter((e) => e.source === source && withinWindow(e, now, windowMs))
    .reduce((sum, e) => sum + e.calls, 0);
}

/**
 * Calls this job may take from this source right now: the limit, minus what has been
 * used in the window, minus what other jobs have reserved, minus the protected floor of
 * any source job that outranks it.
 */
function availableFor(state: LedgerState, source: string, job: string, priority: number, now: number): number {
  const budget = budgetFor(source);
  const used = usedInWindow(state, source, now, budget.windowMs);
  const reservedByOthers = Object.values(state.reservations)
    .filter((r) => r.source === source && r.job !== job)
    .reduce((sum, r) => sum + r.calls, 0);
  const floor = budget.floor;
  const floorProtection = floor && job !== floor.job && floor.priority < priority ? floor.calls : 0;
  return Math.max(0, budget.limit - used - reservedByOthers - floorProtection);
}

function pruneExpired(state: LedgerState, now: number): void {
  for (const [id, r] of Object.entries(state.reservations)) {
    if (Date.parse(r.expires_at) <= now) delete state.reservations[id];
  }
}

function clearsAt(state: LedgerState, source: string, now: number): string | null {
  const budget = budgetFor(source);
  const oldest = state.entries
    .filter((e) => e.source === source && withinWindow(e, now, budget.windowMs))
    .map((e) => Date.parse(e.read_at))
    .sort((a, b) => a - b)[0];
  return oldest ? new Date(oldest + budget.windowMs).toISOString() : null;
}

/**
 * Reserve calls before making them. Throws QuotaExceeded, and writes nothing, when the
 * calls are not available. Nothing is ever spent part way through a request.
 */
export async function reserve(
  source: string,
  job: string,
  calls: number,
  options: { purpose?: string; priority?: number; ttlMs?: number; now?: Date } = {}
): Promise<string> {
  if (!Number.isInteger(calls) || calls <= 0) throw new Error('[callLedger] calls must be a positive whole number');
  const priority = options.priority ?? 50;
  const ttlMs = options.ttlMs ?? 15 * 60 * 1000;
  const s = getStore();
  return s.lock(async () => {
    const now = (options.now ?? new Date()).getTime();
    const state = await s.read();
    pruneExpired(state, now);
    const available = availableFor(state, source, job, priority, now);
    if (calls > available) {
      throw new QuotaExceeded(source, job, calls, available, clearsAt(state, source, now));
    }
    state.seq += 1;
    const id = `${source}:${job}:${now}:${state.seq}`;
    state.reservations[id] = {
      id,
      source,
      job,
      calls,
      purpose: options.purpose ?? '',
      priority,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttlMs).toISOString(),
    };
    await s.write(state);
    return id;
  });
}

/**
 * Write what was actually spent, with the time it was read. A request that failed still
 * spent a call, so it is committed too; a reservation that used fewer calls than it held
 * releases the difference.
 */
export async function commit(
  id: string,
  spent: { calls?: number; readAt?: Date | string; purpose?: string } = {}
): Promise<number> {
  const s = getStore();
  return s.lock(async () => {
    const state = await s.read();
    const r = state.reservations[id];
    if (!r) throw new Error(`[callLedger] no such reservation: ${id}`);
    const calls = spent.calls ?? r.calls;
    if (!Number.isInteger(calls) || calls < 0) throw new Error('[callLedger] calls must be a whole number >= 0');
    if (calls > r.calls) {
      throw new RangeError(`[callLedger] commit ${calls} exceeds the ${r.calls} reserved; reserve more before spending more`);
    }
    const now = Date.now();
    const read = spent.readAt ? new Date(spent.readAt) : new Date(now);
    if (Number.isNaN(read.getTime())) throw new Error('[callLedger] readAt is not a readable date');
    if (calls > 0) {
      state.seq += 1;
      state.entries.push({
        seq: state.seq,
        source: r.source,
        job: r.job,
        calls,
        purpose: spent.purpose ?? r.purpose,
        read_at: read.toISOString(),
        recorded_at: new Date(now).toISOString(),
      });
    }
    delete state.reservations[id];
    await s.write(state);
    return state.seq;
  });
}

/** Give back a reservation that was never spent. */
export async function release(id: string): Promise<void> {
  const s = getStore();
  await s.lock(async () => {
    const state = await s.read();
    delete state.reservations[id];
    await s.write(state);
  });
}

/** Used, reserved, available and per-job totals for every source with an entry. */
export async function ledgerStatus(): Promise<LedgerStatus> {
  const s = getStore();
  const state = await s.read();
  const now = Date.now();
  const sources: LedgerStatus['sources'] = {};
  const seen = new Set<string>([...Object.keys(budgets), ...state.entries.map((e) => e.source)]);
  for (const source of seen) {
    const budget = budgetFor(source);
    const inWindow = state.entries.filter((e) => e.source === source && withinWindow(e, now, budget.windowMs));
    const used = inWindow.reduce((sum, e) => sum + e.calls, 0);
    const reserved = Object.values(state.reservations)
      .filter((r) => r.source === source)
      .reduce((sum, r) => sum + r.calls, 0);
    const byJob: Record<string, number> = {};
    for (const e of inWindow) byJob[e.job] = (byJob[e.job] ?? 0) + e.calls;
    sources[source] = {
      limit: budget.limit,
      window_ms: budget.windowMs,
      used,
      reserved,
      available: Math.max(0, budget.limit - used - reserved),
      by_job: byJob,
      clears_at: clearsAt(state, source, now),
    };
  }
  return { now: new Date(now).toISOString(), sources };
}

/** Test seam: forget the singleton so a fresh store and budgets are picked up. */
export function resetLedgerForTests(): void {
  store = null;
  budgets = { ...SOURCE_BUDGETS };
}
