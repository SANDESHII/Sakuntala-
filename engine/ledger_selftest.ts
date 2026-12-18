import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEntry, verifyChain } from './ledger';

let failures = 0;

function report(name: string, passed: boolean, detail: string) {
  if (passed) {
    console.log(`PASS  ${name}: ${detail}`);
  } else {
    console.log(`FAIL  ${name}: ${detail}`);
    failures++;
  }
}

function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'sakuntala-ledger-selftest-'));

  try {
    const cleanPath = join(workDir, 'ledger.jsonl');
    appendEntry('PREDICTION', { match: 'ARS_CHE', step: 'alpha', prob: 0.54 }, cleanPath);
    appendEntry('PREDICTION', { match: 'LIV_MCI', step: 'alpha', prob: 0.61 }, cleanPath);
    appendEntry('PREDICTION', { match: 'RMA_BAR', step: 'alpha', prob: 0.58 }, cleanPath);

    // Check 1: 3 appended entries verify ok
    const cleanRes = verifyChain(cleanPath);
    report(
      'Append 3 entries and verify',
      cleanRes.ok && cleanRes.entries === 3 && cleanRes.firstBadSeq === null,
      `ok=${cleanRes.ok}, entries=${cleanRes.entries}, firstBadSeq=${cleanRes.firstBadSeq}`
    );

    // Check 2: mutate one character inside entry 2's payload
    const tamperedPath = join(workDir, 'ledger_tampered.jsonl');
    copyFileSync(cleanPath, tamperedPath);
    const lines = readFileSync(tamperedPath, 'utf8').trimEnd().split('\n');
    const mutatedLine2 = lines[1].replace('"alpha"', '"blpha"');
    if (mutatedLine2 === lines[1]) {
      throw new Error('Failed to mutate one character inside entry 2 payload');
    }
    lines[1] = mutatedLine2;
    writeFileSync(tamperedPath, `${lines.join('\n')}\n`, 'utf8');

    const tamperedRes = verifyChain(tamperedPath);
    report(
      'Mutate 1 character in entry 2 payload',
      !tamperedRes.ok && tamperedRes.firstBadSeq === 2,
      `ok=${tamperedRes.ok}, entries=${tamperedRes.entries}, firstBadSeq=${tamperedRes.firstBadSeq}`
    );

    // Check 3: delete entry 2
    const deletedPath = join(workDir, 'ledger_deleted.jsonl');
    copyFileSync(cleanPath, deletedPath);
    const origLines = readFileSync(deletedPath, 'utf8').trimEnd().split('\n');
    const remaining = [origLines[0], origLines[2]];
    writeFileSync(deletedPath, `${remaining.join('\n')}\n`, 'utf8');

    const deletedRes = verifyChain(deletedPath);
    report(
      'Delete entry 2',
      !deletedRes.ok && deletedRes.firstBadSeq === 2,
      `ok=${deletedRes.ok}, entries=${deletedRes.entries}, firstBadSeq=${deletedRes.firstBadSeq}`
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  if (failures > 0) {
    process.exit(1);
  }
}

main();
