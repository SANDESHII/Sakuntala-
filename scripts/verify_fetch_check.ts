/**
 * Verification suite for the fetch check (src/services/fetchCheck.ts).
 *
 * Part 1 runs offline cases: HTML stripping, entity decoding, empty bodies,
 * short bodies and missing words.
 * Part 2 fetches real pages and confirms the gate behaves as promised:
 * a page that carries the words passes quietly, and a blocked or empty page
 * stops the run instead of handing back empty fields.
 *
 * Run: npx tsx scripts/verify_fetch_check.ts
 */
import {
  checkFetchedText,
  fetchCheckedPage,
  stripHtml,
  FetchCheckError,
} from '../src/services/fetchCheck';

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

function expectStop(name: string, fn: () => unknown, reason?: string) {
  try {
    fn();
    failures++;
    console.error(`FAIL  ${name} (expected the check to stop, it did not)`);
  } catch (err) {
    const isCheck = err instanceof FetchCheckError;
    const reasonOk = !reason || (isCheck && err.reason === reason);
    if (isCheck && reasonOk) {
      passes++;
      console.log(`PASS  ${name} (stopped: ${err.reason})`);
    } else {
      failures++;
      console.error(`FAIL  ${name} (wrong failure: ${(err as Error).message})`);
    }
  }
}

const WALL_HTML = `<!doctype html><html><head><title>Before you continue</title>
<script>window.__tcfapi=function(){};</script></head>
<body><div id="sp_message_container">We value your privacy. We and our partners store
and access information on a device, such as cookies, and process personal data.
<button>Accept all</button><button>Reject all</button></div></body></html>`;

const EMPTY_SHELL_HTML = `<!doctype html><html><head><title>News</title>
<script src="/app.js"></script></head><body><div id="root"></div></body></html>`;

const GOOD_PAGE_HTML = `<!doctype html><html><head><title>Team news: Arsenal v Chelsea</title></head>
<body><article><h1>Team news: Arsenal v Chelsea</h1><p>Arsenal confirm the starting XI,
with two changes from the side that won on Saturday. Kick-off 20:00.</p>
<p>${'Match build-up and press conference quotes. '.repeat(12)}</p></article></body></html>`;

function offlineCases() {
  console.log('\n--- offline cases ---');

  const stripped = stripHtml(GOOD_PAGE_HTML);
  check(
    stripped.includes('Team news: Arsenal v Chelsea') && !stripped.includes('<'),
    '1. HTML becomes readable text',
    `${stripped.length} chars`
  );
  check(
    stripHtml('<p>Tom &amp; Jerry&nbsp;live &#39;now&#39;</p>') === "Tom & Jerry live 'now'",
    '2. Entities decode',
    stripHtml('<p>Tom &amp; Jerry&nbsp;live &#39;now&#39;</p>')
  );

  const good = checkFetchedText(GOOD_PAGE_HTML, {
    url: 'https://example.test/team-news',
    expected: ['team news', 'starting xi'],
  });
  check(good.startsWith('Team news'), '3. Good page passes and returns its text');

  const csv = 'Div,Date,HomeTeam,AwayTeam,FTHG,FTAG\nE0,15/08/2026,Arsenal,Chelsea,2,1\n'.repeat(8);
  const csvText = checkFetchedText(csv, {
    url: 'https://example.test/E0.csv',
    expected: ['HomeTeam', 'FTHG'],
    requireAll: true,
  });
  check(csvText.length > 0, '4. Good CSV passes', `${csvText.length} chars`);

  expectStop(
    '5. Empty body stops',
    () => checkFetchedText('', { url: 'https://example.test/empty', expected: ['team news'] }),
    'empty'
  );
  expectStop(
    '6. Empty shell stops (200, nothing inside)',
    () => checkFetchedText(EMPTY_SHELL_HTML, { url: 'https://example.test/shell', expected: ['team news'] }),
    'too-short'
  );
  expectStop(
    '7. Consent wall stops and is named',
    () => checkFetchedText(WALL_HTML, { url: 'https://example.test/wall', expected: ['team news'] }),
    'too-short'
  );
  expectStop(
    '8. Right length, wrong page stops',
    () =>
      checkFetchedText(GOOD_PAGE_HTML.replace(/team news|starting xi/gi, 'transfer gossip'), {
        url: 'https://example.test/wrong',
        expected: ['team news', 'starting xi'],
      }),
    'missing-words'
  );

  try {
    checkFetchedText(WALL_HTML, { url: 'https://example.test/wall', expected: ['team news'] });
  } catch (err) {
    const message = (err as Error).message;
    check(
      message.includes('STOPPED') && message.includes('consent') && message.includes('not "no data"'),
      '9. Failure message says what happened, in words'
    );
  }
}

/**
 * Live cases. Each one says what should happen, so a change in the outside world
 * (a site unblocking, a page redesign) shows up as a failed expectation rather
 * than a silent difference.
 */
const LIVE_CASES: Array<{
  name: string;
  url: string;
  expected: string[];
  requireAll?: boolean;
  outcome: 'pass' | 'stop';
  reason?: string;
}> = [
  {
    name: '10. Real data file from football-data.co.uk (the module\'s own fetch path)',
    url: 'https://www.football-data.co.uk/mmz4281/2526/E0.csv',
    expected: ['HomeTeam', 'FTHG', 'FTAG'],
    requireAll: true,
    outcome: 'pass',
  },
  {
    name: '11. Real club news page (server-rendered)',
    url: 'https://www.liverpoolfc.com/news',
    expected: ['team news', 'line-up', 'starting xi'],
    outcome: 'pass',
  },
  {
    name: '12. Blocked club page (HTTP 403)',
    url: 'https://www.manutd.com/en/news',
    expected: ['team news', 'line-up', 'starting xi'],
    outcome: 'stop',
    reason: 'http-error',
  },
  {
    name: '13. JavaScript-only shell at a club site (200 OK, page text is nav only)',
    url: 'https://www.tottenhamhotspur.com/news',
    expected: ['team news', 'line-up', 'starting xi'],
    outcome: 'stop',
    reason: 'missing-words',
  },
];

async function liveCases() {
  console.log('\n--- live pages ---');
  for (const testCase of LIVE_CASES) {
    try {
      const result = await fetchCheckedPage(testCase.url, {
        expected: testCase.expected,
        requireAll: testCase.requireAll,
        retries: 0,
      });
      if (testCase.outcome === 'pass') {
        passes++;
        console.log(
          `PASS  ${testCase.name} (HTTP ${result.status}, ${result.text.length} chars, matched ${result.matched.map((w) => `"${w}"`).join(', ')})`
        );
      } else {
        failures++;
        console.error(`FAIL  ${testCase.name} (expected a stop, page passed with ${result.text.length} chars)`);
      }
    } catch (err) {
      const reasonOk = !testCase.reason || (err instanceof FetchCheckError && err.reason === testCase.reason);
      if (err instanceof FetchCheckError && testCase.outcome === 'stop' && reasonOk) {
        passes++;
        console.log(`PASS  ${testCase.name} (stopped: ${err.reason}, ${err.textLength} chars)`);
        console.log(
          err.message
            .split('\n')
            .map((line) => `        ${line}`)
            .join('\n')
        );
      } else {
        failures++;
        console.error(`FAIL  ${testCase.name} (${(err as Error).message})`);
      }
    }
  }
}

async function main() {
  offlineCases();
  await liveCases();
  console.log(`\nFetch check verification complete: ${passes} passed, ${failures} failed.`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
