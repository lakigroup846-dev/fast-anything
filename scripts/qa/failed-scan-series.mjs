import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { locate, target } from './failed-scan-stage.mjs';

// One bounded series of the complete, unchanged verdict test, to catch the scan that loses
// lib.mjs::unique with its own evidence. Hypothesis: the loss is a property of a single scan, so it also
// happens when this file runs alone, and the records of that scan show the step that lost the function.
//
// The limits are fixed before the run. The series ends at the first missing focus, and a failure of any
// kind stays a failure: nothing is retried until it passes, and a clean series says only "not observed".
// No load is added, and the test, its workload, the sampling interval and the sampler are the ordinary ones.
export const REPETITIONS = 30;
export const LAST_START_MS = 22 * 60_000;
export const TESTS = 7;
const oracle = 'tests/v5-verdicts.test.mjs';
const oracleHash = 'fc5d7b146f39b21b45eda21317d8a3b020ac9f73e76b42551a56d489282ea2fb';

const records = (dir, start) =>
  readdirSync(dir)
    .filter((file) => file.startsWith(start) && file.endsWith('.json'))
    .sort()
    .map((file) => JSON.parse(readFileSync(join(dir, file), 'utf8')));

/** What one repetition left: its tests, one scan record for each, and the scans that lost the function. */
export function observe(dir, { status, signal, ms }) {
  const problems = [];
  const load = (what, read) => {
    try {
      return read();
    } catch {
      problems.push(what + ' cannot be read');
      return [];
    }
  };
  const tests = load('the test results', () =>
    readFileSync(join(dir, 'tests.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((text) => JSON.parse(text)),
  );
  const scans = load('the scan records', () => records(dir, 'scan-'));
  const failures = load('the failure records', () => records(dir, 'focus-failure-'));
  const count = (status) => tests.filter((t) => t.status === status).length;
  const of = (list, session) => list.find((x) => x.session === session && session !== null);
  const lost = tests
    .filter((t) => t.missing_focus)
    .map((t) => ({
      test: t.test,
      session: t.session,
      ...locate(of(failures, t.session), of(scans, t.session)),
    }));
  const others = tests.filter((t) => t.status === 'fail' && !t.missing_focus);
  if (tests.length !== TESTS) problems.push(tests.length + ' tests reported, not ' + TESTS);
  if (tests.some((t) => t.skipped)) problems.push('a test was skipped');
  // Every test makes one scan. Only a test that failed for another reason may have ended before its own.
  const sessions = new Set(scans.map((s) => s.session)).size;
  if (sessions !== scans.length || sessions > TESTS || sessions < TESTS - others.length)
    problems.push(scans.length + ' scan records, not one for each test');
  if (status === 0 && count('fail')) problems.push('the run passed with failed tests');
  if (status !== 0 && !count('fail')) problems.push('the run failed without a failed test');
  // A failure record that no failed test names is reported, and is not the event this series looks for.
  const claimed = new Set(lost.map((x) => x.session));
  const unclaimed = failures.filter((f) => !claimed.has(f.session)).map((f) => f.session);
  if (unclaimed.length) problems.push('a failure record belongs to no failed test');
  // What the saved records say: a scan has a function profile when it is a replay with at least one,
  // and several when repeat profiling left more than one in the same process.
  const profiled = scans.filter((s) => s.level === 'replay' && s.profiles.length > 0);
  return {
    exit: status,
    signal: signal ?? null,
    ms: Math.round(ms),
    tests: { ran: tests.length, pass: count('pass'), fail: count('fail') },
    scans: scans.length,
    profiled_scans: profiled.length,
    multi_profile_scans: profiled.filter((s) => s.profiles.length > 1).length,
    lost,
    other_failures: others.map(({ test, failure }) => ({ test, failure })),
    unclaimed,
    problems,
  };
}

/** Runs `repeat(n)` until the function is lost or a limit is met, and calls `save` after every step. */
export function series(repeat, save = () => {}, clock = () => performance.now()) {
  const began = clock();
  const done = {
    v: 1,
    target: target.file + '::' + target.name,
    planned: REPETITIONS,
    last_start_ms: LAST_START_MS,
    stopped: null,
    observed: false,
    exit: 1,
    repetitions: [],
  };
  const stop = (reason) => {
    done.stopped = reason;
    const clean = done.repetitions.every((r) => r.exit === 0 && !r.problems.length);
    done.exit = done.repetitions.length && clean && !done.observed ? 0 : 1;
    save(done);
    return done;
  };
  for (let n = 1; n <= REPETITIONS; n++) {
    if (clock() - began >= LAST_START_MS) return stop('time');
    const result = repeat(n);
    done.repetitions.push({ n, ...result });
    done.observed = result.lost.length > 0;
    if (done.observed) return stop('lost');
    // Without its records another repetition could fail and again leave nothing to read.
    if (result.problems.length) return stop('evidence');
    save(done);
  }
  return stop('repetitions');
}

function checkEnvironment() {
  // Names only: an inherited value is never printed.
  for (const [name, value] of Object.entries(process.env))
    if (
      value &&
      (/^(?:FAST_ANYTHING_HOME|NODE_OPTIONS|NODE_TEST_CONTEXT|FA_PROFILE_DIAGNOSTICS)$/.test(name) ||
        name.startsWith('FAST_PROBE_'))
    )
      throw new Error('Unset ' + name + ' before the series.');
  const hash = createHash('sha256').update(readFileSync(oracle)).digest('hex');
  if (hash !== oracleHash) throw new Error(oracle + ' is not the original test.');
}

function main() {
  checkEnvironment();
  if (process.argv[2] === '--check-environment') return 0;
  if (process.argv.length > 2) throw new Error('The only accepted argument is --check-environment.');
  for (const built of [
    'dist/engine.js',
    process.platform === 'win32' ? 'bin/fa-worker.exe' : 'bin/fa-worker',
  ])
    if (!existsSync(built)) throw new Error('Build first: ' + built + ' is missing.');
  const output = resolve('diagnostic', 'failed-scan');
  if (existsSync(output)) throw new Error('diagnostic/failed-scan is left from another series.');
  mkdirSync(output, { recursive: true });
  const save = (done) => writeFileSync(join(output, 'series.json'), JSON.stringify(done, null, 1) + '\n');
  const done = series((n) => {
    checkEnvironment();
    const dir = join(output, 'run-' + String(n).padStart(2, '0'));
    mkdirSync(dir);
    console.log(`\n[failed-scan] repetition ${n} of at most ${REPETITIONS}`);
    const start = performance.now();
    const run = spawnSync(
      process.execPath,
      [
        '--test',
        '--test-concurrency=1',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=./scripts/qa/failed-scan-reporter.mjs',
        '--test-reporter-destination=' + join(dir, 'tests.jsonl'),
        oracle,
      ],
      {
        env: {
          ...process.env,
          FAST_PROBE_PROFILE_DIAGNOSTICS: '1',
          FAST_PROBE_PROFILE_DIAGNOSTICS_DIR: dir,
          FA_PROFILE_DIAGNOSTICS: '1',
          TERM: 'dumb',
          NO_COLOR: '1',
        },
        stdio: 'inherit',
      },
    );
    const result = observe(dir, { status: run.status, signal: run.signal, ms: performance.now() - start });
    console.log('[failed-scan] ' + JSON.stringify(result));
    return result;
  }, save);
  const ran = done.repetitions.length;
  console.log(
    done.observed
      ? `[failed-scan] lost in repetition ${ran}. The records are in run-${String(ran).padStart(2, '0')}.`
      : `[failed-scan] not observed in ${ran} repetitions (${done.stopped}). That is no evidence of a fix.`,
  );
  return done.exit;
}

if (import.meta.main) process.exitCode = main();
