import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface LedgerEntry<T = unknown> {
  seq: number;
  ts_utc: string;
  kind: string;
  payload: T;
  prev: string;
  hash: string;
}

export interface VerifyChainResult {
  ok: boolean;
  entries: number;
  firstBadSeq: number | null;
}

function getDefaultLedgerPath(): string {
  return resolve(process.cwd(), 'data', 'ledger.jsonl');
}

const GENESIS_PREV = '0'.repeat(64);
const EXPECTED_KEY_ORDER = ['seq', 'ts_utc', 'kind', 'payload', 'prev', 'hash'] as const;

function computeEntryHash<T>(
  seq: number,
  ts_utc: string,
  kind: string,
  payload: T,
  prev: string
): string {
  const body = { seq, ts_utc, kind, payload, prev };
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

function splitJsonlLines(content: string): string[] {
  const normalized = content.replace(/\r\n/g, '\n');
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (trimmedTrailing.length === 0) return [];
  return trimmedTrailing.split('\n');
}

export function appendEntry<T = unknown>(
  kind: string,
  payload: T,
  ledgerPath: string = getDefaultLedgerPath()
): LedgerEntry<T> {
  mkdirSync(dirname(ledgerPath), { recursive: true });

  let seq = 1;
  let prev = GENESIS_PREV;

  if (existsSync(ledgerPath)) {
    const raw = readFileSync(ledgerPath, 'utf8');
    const lines = splitJsonlLines(raw);
    if (lines.length > 0) {
      const last = JSON.parse(lines[lines.length - 1]) as Partial<LedgerEntry>;
      if (typeof last.seq !== 'number' || !Number.isInteger(last.seq) || typeof last.hash !== 'string') {
        throw new Error('Cannot append to corrupted ledger file.');
      }
      seq = last.seq + 1;
      prev = last.hash;
    }
  }

  const ts_utc = new Date().toISOString();
  const hash = computeEntryHash(seq, ts_utc, kind, payload, prev);
  const entry: LedgerEntry<T> = { seq, ts_utc, kind, payload, prev, hash };

  appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

export function verifyChain(ledgerPath: string = getDefaultLedgerPath()): VerifyChainResult {
  if (!existsSync(ledgerPath)) {
    return { ok: true, entries: 0, firstBadSeq: null };
  }

  const raw = readFileSync(ledgerPath, 'utf8');
  const lines = splitJsonlLines(raw);
  let prevHash = GENESIS_PREV;

  for (let i = 0; i < lines.length; i++) {
    const expectedSeq = i + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return { ok: false, entries: lines.length, firstBadSeq: expectedSeq };
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, entries: lines.length, firstBadSeq: expectedSeq };
    }

    const keys = Object.keys(parsed);
    if (
      keys.length !== EXPECTED_KEY_ORDER.length ||
      EXPECTED_KEY_ORDER.some((k, idx) => keys[idx] !== k)
    ) {
      return { ok: false, entries: lines.length, firstBadSeq: expectedSeq };
    }

    const record = parsed as LedgerEntry;
    if (
      record.seq !== expectedSeq ||
      typeof record.ts_utc !== 'string' ||
      typeof record.kind !== 'string' ||
      record.prev !== prevHash ||
      typeof record.hash !== 'string'
    ) {
      return { ok: false, entries: lines.length, firstBadSeq: expectedSeq };
    }

    const expectedHash = computeEntryHash(
      record.seq,
      record.ts_utc,
      record.kind,
      record.payload,
      record.prev
    );
    if (record.hash !== expectedHash) {
      return { ok: false, entries: lines.length, firstBadSeq: expectedSeq };
    }

    prevHash = record.hash;
  }

  return { ok: true, entries: lines.length, firstBadSeq: null };
}
