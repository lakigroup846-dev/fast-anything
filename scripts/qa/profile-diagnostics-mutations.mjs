import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import assert from 'node:assert/strict';

// [HEAVY] production-only mutations of this branch, never a watcher or a mock.
// Every mutation must compile and reach a new, explicit diagnostic assertion.
// Each mutation rebuilds the real dist or Rust-embedded probe before its test.
const output = process.env.PROFILE_DIAGNOSTICS_MUTATION_LOG;
if (!output) throw new Error('Set PROFILE_DIAGNOSTICS_MUTATION_LOG to a new JSON log path.');
const env = {
  ...process.env,
  RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN || '1.101.0',
  CARGO_NET_OFFLINE: 'true',
};
delete env.RUST_TOOLCHAIN;
const mutations = [
  {
    id: 'all-hot-known-candidates',
    file: 'src/insights.ts',
    from: 'const hot = scan.hot;',
    to: 'const hot = scan.hot.filter((h) => !h.known);',
    rebuild: ['npm', ['run', 'build:ts']],
    assertion:
      'not ok 10 - opt-in all-hot identities include actual known states and exact eight-row omissions',
  },
  {
    id: 'profile-report-read-failure-propagation',
    file: 'crates/fa-measure/src/run.rs',
    from: 'report_read_failed |= profile_diagnostics;',
    to: 'report_read_failed |= false;',
    rebuild: ['npm', ['run', 'build:worker']],
    assertion:
      'not ok 7 - real worker distinguishes a corrupted probe report from raw-unavailable and valid empty profiles',
  },
  {
    id: 'profile-report-read-failure-valid-empty',
    file: 'crates/fa-measure/src/profile.rs',
    from: 'if profiled.report_read_failed && std::env::var_os("FA_PROFILE_DIAGNOSTICS")',
    to: 'if std::env::var_os("FA_PROFILE_DIAGNOSTICS")',
    rebuild: ['npm', ['run', 'build:worker']],
    assertion: 'valid empty is not a report read failure',
  },
  {
    id: 'focus-context-attachment',
    file: 'src/insights.ts',
    from: 'return withProfileDiagnostics(scan, message);',
    to: "return withProfileDiagnostics(scan, message) && '';",
    rebuild: ['npm', ['run', 'build:ts']],
  },
  {
    id: 'diagnostic-export-privacy',
    file: 'src/session-storage.ts',
    from: 'if (!kind) continue;',
    to: 'if (!kind && !note) continue;',
    rebuild: ['npm', ['run', 'build:ts']],
  },
  {
    id: 'raw-identity-opt-in',
    file: 'crates/fa-lang-node/rt/probe.cjs',
    from: 'if (!enabled) return;',
    to: 'if (enabled) return;',
    rebuild: ['npm', ['run', 'build:worker']],
  },
  {
    id: 'unrequested-profile-notes',
    file: 'crates/fa-lang-node/rt/probe.cjs',
    from: "process.env.FAST_PROBE_PROFILE_DIAGNOSTICS === '1' && spec.interval_s > 0;",
    to: "process.env.FAST_PROBE_PROFILE_DIAGNOSTICS === '1' && spec.interval_s >= 0;",
    rebuild: ['npm', ['run', 'build:worker']],
  },
];
const nodeHash = () =>
  spawnSync(
    'sha256sum',
    mutations.map((m) => m.file),
    { encoding: 'utf8' },
  );
const logPath = resolve(output);
mkdirSync(dirname(logPath), { recursive: true });
const artifacts = [];
const results = [];
const productionSourceHashes = mutations.map((m) => `${hash(m.file)}  ${m.file}`);
const originalTest = hash('tests/v5-profile-diagnostics.test.mjs');
const before = nodeHash();
console.log(`Before mutation: ${before.stdout.trim()}`);
for (const mutation of mutations) {
  const path = mutation.file;
  const original = readFileSync(path, 'utf8');
  const started = process.hrtime.bigint();
  let run;
  let error;
  try {
    assert.equal(original.split(mutation.from).length, 2, `${path}: expected one mutation site`);
    const changed = original.replace(mutation.from, mutation.to);
    assert.notEqual(changed, original);
    writeFileSync(path, changed);
    const [command, args] = mutation.rebuild;
    const build = spawnSync(command, args, { stdio: 'inherit', env });
    if (build.error || build.status !== 0) {
      throw new Error(
        `${mutation.id}: mutation build did not complete: ${build.error?.message || build.status}`,
      );
    }
    const test = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=tap', '--test-concurrency=1', 'tests/v5-profile-diagnostics.test.mjs'],
      { encoding: 'utf8', env },
    );
    const testLog = logPath.replace(/\.json$/, '') + '.' + mutation.id + '.log';
    writeFileSync(testLog, test.stdout + test.stderr);
    artifacts.push(testLog);
    assert.notEqual(test.status, 0, `${mutation.id}: mutation survived; diagnostic check has no teeth`);
    const red = /^not ok \d+ - /m.test(test.stdout) && /^\s+code: 'ERR_ASSERTION'/m.test(test.stdout);
    assert.ok(red, `${mutation.id}: nonzero did not reach a diagnostic assertion`);
    if (mutation.assertion) {
      assert.ok(
        test.stdout.includes(mutation.assertion),
        `${mutation.id}: must fail the new bounded diagnostic requirement`,
      );
    }
    run = {
      status: test.status,
      total: matches(test.stdout, 'tests'),
      passed: matches(test.stdout, 'pass'),
      failed: matches(test.stdout, 'fail'),
    };
    console.log(`${mutation.id}: caught by focused assertions; exit ${test.status}`);
  } catch (caught) {
    error = caught;
  } finally {
    // Restore the production source regardless of build/test/exit status.
    writeFileSync(path, original);
    assert.equal(readFileSync(path, 'utf8'), original, `${path}: source restoration failed`);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    results.push({
      ...mutation,
      run,
      testLog: artifacts.at(-1),
      testHash: originalTest,
      elapsedMs: Math.round(elapsedMs),
      error: error?.message,
      host: hostname(),
    });
    if (output) {
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(
        logPath,
        JSON.stringify({ before: before.stdout, after: nodeHash().stdout, results }, null, 2),
      );
    }
  }
  if (error) {
    console.error(error.message);
    process.exit(1);
  }
}
const after = nodeHash();
assert.equal(after.stdout, before.stdout, 'The production sources changed across the mutation pair.');
assert.equal(after.status, 0);
assert.deepEqual(
  mutations.map((m) => `${hash(m.file)}  ${m.file}`),
  productionSourceHashes,
  'every production source must be restored byte-for-byte',
);
// Restoring sources does not restore dist or the Rust worker: do it now so no
// later focused oracle can mistake a mutant artifact for this branch.
const restore = spawnSync('npm', ['run', 'build'], { env, stdio: 'inherit' });
assert.equal(restore.error, undefined, `restoration build failed: ${restore.error?.message}`);
assert.equal(restore.status, 0, 'restoration build exit must be zero');
assert.equal(hash('tests/v5-profile-diagnostics.test.mjs'), originalTest);
console.log(`Restored production: ${after.stdout.trim()}`);
mkdirSync(dirname(logPath), { recursive: true });
writeFileSync(
  logPath,
  JSON.stringify({ before: before.stdout, after: after.stdout, originalTest, results }, null, 2),
);
console.log(
  '[HEAVY] focused mutation controls PASS; production sources and real binaries restored, focused GREEN still required.',
);

function hash(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function matches(text, label) {
  const result = text.match(new RegExp(`^# ${label} (\\d+)$`, 'm'));
  return result ? Number(result[1]) : null;
}
