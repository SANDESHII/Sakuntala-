/**
 * fetchCheck — a fetch is only finished when the words we asked for are in the answer.
 *
 * A 200 response is not proof that we got the page. Cookie and consent walls,
 * captcha gates, JavaScript-only shells and soft blocks all answer 200 with HTML
 * that contains none of the content we wanted. Without this gate the parser sees
 * zero rows, the model sees nothing to read, and both report "not found" as if it
 * were a fact about the football.
 *
 * So: after every text fetch, name the words that must be present and let this
 * module stop the run when they are not. It never guesses, never fills in, and
 * never falls back to an empty result.
 *
 * No imports on purpose: this file is a leaf so any caller (server, scripts,
 * recorder jobs) can use it without pulling the rest of the app in.
 */

export type FetchCheckReason = 'http-error' | 'empty' | 'too-short' | 'missing-words';

export interface FetchCheckOptions {
  /** Where the text came from, used only to make the failure message readable. */
  url: string;
  /** Words or phrases the page must contain. Matching ignores case and spacing. */
  expected: string[];
  /** When true every expected phrase must appear. Default: at least one. */
  requireAll?: boolean;
  /** Minimum readable characters. Default 200. */
  minLength?: number;
}

export class FetchCheckError extends Error {
  readonly url: string;
  readonly reason: FetchCheckReason;
  readonly expected: string[];
  readonly found: string[];
  readonly textLength: number;
  readonly sample: string;
  readonly looksLike: string | null;

  constructor(
    url: string,
    reason: FetchCheckReason,
    expected: string[],
    found: string[],
    textLength: number,
    sample: string,
    looksLike: string | null
  ) {
    super(
      [
        '[FetchCheck] STOPPED: this fetch did not return what we asked for.',
        `  url: ${url}`,
        `  asked for ${expected.length > 1 ? '(any of)' : ''}: ${expected.map((w) => `"${w}"`).join(', ')}`,
        `  found: ${found.length > 0 ? found.map((w) => `"${w}"`).join(', ') : 'none of them'}`,
        `  readable text: ${textLength} characters`,
        looksLike ? `  looks like: ${looksLike}` : '',
        `  first ${Math.min(sample.length, 180)} characters: "${sample.slice(0, 180)}"`,
        '  Nothing was parsed and nothing was filled in. This is not "no data".',
      ]
        .filter(Boolean)
        .join('\n')
    );
    this.name = 'FetchCheckError';
    this.url = url;
    this.reason = reason;
    this.expected = expected;
    this.found = found;
    this.textLength = textLength;
    this.sample = sample;
    this.looksLike = looksLike;
  }
}

/** Phrases that usually mean we were served a gate rather than the page. */
const WALL_HINTS = [
  'enable javascript',
  'javascript is disabled',
  'consent',
  'cookie',
  'captcha',
  'are you a robot',
  'verify you are human',
  'just a moment',
  'access denied',
  'request could not be satisfied',
  'sign in to continue',
  'subscribe to continue',
  'unusual traffic',
];

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  rsquo: "'",
  lsquo: "'",
  hellip: '...',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    const named = ENTITIES[body.toLowerCase()];
    return named ?? whole;
  });
}

/** True when the payload is markup rather than plain text. */
export function isLikelyHtml(text: string): boolean {
  const head = text.slice(0, 2000).toLowerCase();
  return head.includes('<!doctype html') || head.includes('<html') || head.includes('<body');
}

/**
 * Reduce an HTML document to the words a reader would see.
 * Scripts, styles, templates and comments are dropped, tags become spaces.
 */
export function stripHtml(html: string): string {
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const withoutTags = withoutBlocks.replace(/<[^>]*>/g, ' ');
  return decodeEntities(withoutTags).replace(/\s+/g, ' ').trim();
}

function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Hints that mean a gate rather than a page, even when the page is long. */
const GATE_HINTS = [
  'enable javascript',
  'javascript is disabled',
  'captcha',
  'are you a robot',
  'verify you are human',
  'just a moment',
  'access denied',
  'request could not be satisfied',
  'unusual traffic',
];

function describeWall(text: string): string | null {
  const low = normalise(text);
  const hits = WALL_HINTS.filter((hint) => low.includes(hint));
  if (hits.length === 0) return null;
  const gate = hits.filter((hint) => GATE_HINTS.includes(hint));
  const named = (gate.length > 0 ? gate : hits).slice(0, 3).join(', ');
  if (gate.length > 0) return `a captcha or bot-check wall (saw ${named})`;
  if (low.length < 600) return `a consent or cookie wall (saw ${named})`;
  return `a page that mentions ${named} but does not carry the content we asked for`;
}

/**
 * Readable text of a fetch, or a thrown FetchCheckError.
 * Returns the text (HTML stripped) so the caller can use exactly what was checked.
 */
export function checkFetchedText(rawText: string, options: FetchCheckOptions): string {
  const minLength = options.minLength ?? 200;
  const text = isLikelyHtml(rawText) ? stripHtml(rawText) : rawText.replace(/\s+/g, ' ').trim();
  const low = normalise(text);
  const expected = options.expected.filter((word) => word.trim().length > 0);
  const found = expected.filter((word) => low.includes(normalise(word)));
  const sample = text.slice(0, 300);

  if (text.length === 0) {
    throw new FetchCheckError(options.url, 'empty', expected, found, 0, sample, describeWall(text));
  }
  if (text.length < minLength) {
    throw new FetchCheckError(
      options.url,
      'too-short',
      expected,
      found,
      text.length,
      sample,
      describeWall(text) ?? 'an empty shell: the page answered but carried almost no text'
    );
  }

  const enough = options.requireAll ? found.length === expected.length : found.length > 0;
  if (!enough) {
    throw new FetchCheckError(
      options.url,
      'missing-words',
      expected,
      found,
      text.length,
      sample,
      describeWall(text) ?? 'a page without the content we asked for (soft block, wrong page or JS-only shell)'
    );
  }

  return text;
}

export interface FetchCheckedPageResult {
  url: string;
  status: number;
  text: string;
  bytes: number;
  matched: string[];
}

/**
 * Fetch a page and refuse to return it unless it carries the expected words.
 * Retries only on transport failures; a content failure is final.
 */
export async function fetchCheckedPage(
  url: string,
  options: Omit<FetchCheckOptions, 'url'> & {
    headers?: Record<string, string>;
    timeoutMs?: number;
    retries?: number;
  }
): Promise<FetchCheckedPageResult> {
  const retries = options.retries ?? 1;
  const timeoutMs = options.timeoutMs ?? 15000;
  let lastTransportError: Error | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'AlphaTerminal/1.0 (+fetch-check)',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
          ...options.headers,
        },
        signal: controller.signal,
      });
      clearTimeout(timer);

      const raw = await res.text();
      if (!res.ok) {
        const readable = isLikelyHtml(raw) ? stripHtml(raw) : raw.replace(/\s+/g, ' ').trim();
        throw new FetchCheckError(
          url,
          'http-error',
          options.expected,
          [],
          readable.length,
          readable.slice(0, 300),
          `an HTTP ${res.status} block, not the page`
        );
      }

      const text = checkFetchedText(raw, { ...options, url });
      const low = normalise(text);
      return {
        url,
        status: res.status,
        text,
        bytes: raw.length,
        matched: options.expected.filter((word) => low.includes(normalise(word))),
      };
    } catch (err: unknown) {
      clearTimeout(timer);
      if (err instanceof FetchCheckError) throw err;
      lastTransportError = err instanceof Error ? err : new Error(String(err));
      if (attempt >= retries) break;
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }

  throw new Error(`[FetchCheck] transport failed for ${url}: ${lastTransportError?.message ?? 'unknown error'}`);
}
