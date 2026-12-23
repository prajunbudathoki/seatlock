/**
 * `npm run proof`: one command that shows SeatLock's guarantees hold, criterion by criterion.
 *
 * It runs the tests that prove each runnable PRD §11 success criterion, against the real test
 * database (`docker compose up -d db` first), and prints a scoreboard. Race tests run 100 times by
 * default, as PRD §11 #1 asks; `RACE_RUNS=20 npm run proof` is faster.
 *
 * Nothing here is new evidence: every line is an existing test. The script only picks them, runs
 * them together, and says which guarantee each one stands behind. Exit code 1 if any fails.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Criterion {
  id: string;
  claim: string;
  /** Test files and, inside them, the test names (substrings) that prove the claim. */
  proofs: { file: string; tests: string[] }[];
}

const CRITERIA: Criterion[] = [
  {
    id: '§11 #1',
    claim: 'Two users cannot hold the same seat',
    proofs: [
      { file: 'holds-naive', tests: ['lets many users "successfully" hold the same seat'] },
      {
        file: 'holds-concurrency',
        tests: [
          'race for one seat: exactly one wins',
          'a crowd grabbing random overlapping seat sets',
        ],
      },
    ],
  },
  {
    id: '§11 #2',
    claim: 'Multi-seat holds never deadlock or partially succeed',
    proofs: [
      { file: 'holds-concurrency', tests: ['overlapping multi-seat requests in opposite orders'] },
    ],
  },
  {
    id: '§11 #3',
    claim: 'Expired holds release their seats, with no cleanup job',
    proofs: [
      { file: 'expiry-sweeper', tests: ['with no sweeper running, an expired seat can be held'] },
      { file: 'expiry-concurrency', tests: ['never fails, never double-books, never deadlocks'] },
    ],
  },
  {
    id: '§11 #4',
    claim: 'Repeated checkouts create one order and one payment',
    proofs: [
      {
        file: 'checkout-concurrency',
        tests: [
          'simultaneous requests with the SAME key',
          'simultaneous requests with DIFFERENT keys',
        ],
      },
      {
        file: 'idempotency',
        tests: ['a retry with the same key replays', 'the same key for a different request is 422'],
      },
    ],
  },
  {
    id: '§11 #5',
    claim: 'Failed payments never confirm bookings',
    proofs: [
      {
        file: 'payments',
        tests: ['a decline fails the order', 'a stale event out of order (failure after success)'],
      },
    ],
  },
  {
    id: '§11 #6',
    claim: 'Late or unknown payments end consistently; no money kept without a seat',
    proofs: [
      {
        file: 'payments',
        tests: [
          'cancels the order, frees what was still ours, refunds',
          'a success arriving after we had given up',
        ],
      },
      {
        file: 'payments-concurrency',
        tests: ["exactly one gets the seat, and the loser's money is refunded"],
      },
      {
        file: 'reconciliation',
        tests: [
          'a timeout is unknown, not failed',
          'timeout AND the webhook lost',
          'a crash between commit and the gateway call',
          'random tokens, lost/duplicated/reordered webhooks',
        ],
      },
    ],
  },
  {
    id: '§11 #7',
    claim: 'Duplicate webhooks are harmless',
    proofs: [
      {
        file: 'payments',
        tests: ['the same event delivered 5 times changes state once', '5 simultaneous deliveries'],
      },
    ],
  },
  {
    id: 'ADR-016',
    claim: 'Abuse is limited without locking victims out',
    proofs: [
      {
        file: 'rate-limits',
        tests: [
          'refuses the 4th attempt',
          'does not lock the victim out',
          'ignores X-Forwarded-For by default',
        ],
      },
    ],
  },
  {
    id: 'API docs',
    claim: 'The OpenAPI document matches the running API',
    proofs: [
      {
        file: 'openapi',
        tests: [
          'is valid OpenAPI 3.1',
          'lists exactly the routes Express serves',
          'every documented success response',
        ],
      },
    ],
  },
];

interface VitestReport {
  testResults: {
    name: string;
    assertionResults: { fullName: string; status: string; duration?: number }[];
  }[];
}

const raceRuns = process.env.RACE_RUNS ?? '100';
const files = [...new Set(CRITERIA.flatMap((c) => c.proofs.map((p) => p.file)))];
const outDir = mkdtempSync(join(tmpdir(), 'seatlock-proof-'));
const outFile = join(outDir, 'report.json');

console.log(
  `Running ${String(files.length)} test files (RACE_RUNS=${raceRuns}) against the test database...\n`,
);
const started = Date.now();
const run = spawnSync(
  'npx',
  [
    'vitest',
    'run',
    ...files.map((f) => `test/integration/${f}.test.ts`),
    '--reporter=dot',
    '--reporter=json',
    `--outputFile.json=${outFile}`,
  ],
  { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, RACE_RUNS: raceRuns } },
);

let report: VitestReport;
try {
  report = JSON.parse(readFileSync(outFile, 'utf8')) as VitestReport;
} catch {
  console.error(
    '\nThe tests did not produce a report. Is the database up? `docker compose up -d db`',
  );
  process.exit(1);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}

const results = report.testResults.flatMap((file) =>
  file.assertionResults.map((t) => ({
    file: /([^/]+)\.test\.ts$/.exec(file.name)?.[1] ?? file.name,
    name: t.fullName,
    passed: t.status === 'passed',
  })),
);

let allPassed = true;
console.log('\nSeatLock guarantees\n');
for (const criterion of CRITERIA) {
  const lines: string[] = [];
  let ok = true;
  for (const proof of criterion.proofs) {
    for (const wanted of proof.tests) {
      const matched = results.filter((r) => r.file === proof.file && r.name.includes(wanted));
      // A proof that matches no test proves nothing: a renamed test must fail the scoreboard.
      const passed = matched.length > 0 && matched.every((r) => r.passed);
      ok &&= passed;
      lines.push(
        `      ${passed ? '✓' : '✗'} ${proof.file}: ${matched[0]?.name ?? `${wanted} (NOT FOUND)`}`,
      );
    }
  }
  allPassed &&= ok;
  console.log(`${ok ? '✅' : '❌'} ${criterion.id.padEnd(9)} ${criterion.claim}`);
  if (!ok || process.env.PROOF_VERBOSE) console.log(lines.join('\n'));
}

const seconds = Math.round((Date.now() - started) / 1000);
console.log(`
   §11 #8   Measured performance: docs/performance/seat-map-cache.md, docs/performance/baseline.md
   §11 #9   Reproducible environment: CI runs the full suite and a Docker smoke test on every push

${allPassed ? 'All guarantees hold.' : 'SOME GUARANTEES FAILED (see ✗ above).'} ${String(results.length)} tests in ${String(seconds)} s. PROOF_VERBOSE=1 lists every test.`);

process.exit(allPassed && run.status === 0 ? 0 : 1);
