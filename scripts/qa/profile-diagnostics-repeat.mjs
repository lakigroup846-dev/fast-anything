import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Run this separately from the ordinary CI suite. This is an instrumented
// repetition of the original test, not an A/B comparison or a macOS reproducer.
// No test statement, inspector interval, work amount, or oracle is edited.
// Only these two probe settings are intentional. Inherited preload/spec/debug
// state could change collection or persist private state before this runner's
// first build. Report only variable names, never inherited values.
for (const [name, value] of Object.entries(process.env)) {
  if (
    value &&
    (name === 'FAST_ANYTHING_HOME' || name === 'NODE_OPTIONS' || name === 'FA_PROFILE_DIAGNOSTICS')
  )
    throw new Error(`Diagnostic environment refused: unset ${name} before the run.`);
  if (
    value &&
    name.startsWith('FAST_PROBE_') &&
    !['FAST_PROBE_PROFILE_DIAGNOSTICS', 'FAST_PROBE_PROFILE_DIAGNOSTICS_DIR'].includes(name)
  )
    throw new Error(`Diagnostic environment refused: unset ${name} before the run.`);
}
if (process.env.FAST_PROBE_PROFILE_DIAGNOSTICS_DIR) {
  const expected = resolve(process.env.GITHUB_WORKSPACE || process.cwd(), 'diagnostic');
  if (resolve(process.env.FAST_PROBE_PROFILE_DIAGNOSTICS_DIR) !== expected)
    throw new Error(
      'Diagnostic environment refused: FAST_PROBE_PROFILE_DIAGNOSTICS_DIR must name workspace/diagnostic.',
    );
}
console.log('[diagnostic environment] private state and profiler injection are absent.');
if (process.argv[2] === '--check-environment') process.exit(0);
if (process.argv.length > 2) throw new Error('The only accepted argument is --check-environment.');

const retained = !!process.env.FAST_PROBE_PROFILE_DIAGNOSTICS_DIR;
const output = resolve(
  retained
    ? process.env.FAST_PROBE_PROFILE_DIAGNOSTICS_DIR
    : mkdtempSync(join(tmpdir(), 'fa-profile-diagnostic-')),
);
if (!retained) process.once('exit', () => rmSync(output, { recursive: true, force: true }));
const env = {
  ...process.env,
  FAST_PROBE_PROFILE_DIAGNOSTICS: '1',
  FAST_PROBE_PROFILE_DIAGNOSTICS_DIR: output,
  FA_PROFILE_DIAGNOSTICS: '1',
  CARGO_NET_OFFLINE: 'true',
  TERM: 'dumb',
  NO_COLOR: '1',
};
console.log(
  '[HEAVY] instrumented original-verdict repetition; raw sampling and all assertions are unchanged.',
);
console.log(`[diagnostic session] ${join(output, 'session.json')}`);
for (const [command, args] of [
  ['npm', ['run', 'build']],
  [process.execPath, ['--test', '--test-concurrency=1', 'tests/v5-verdicts.test.mjs']],
]) {
  const run = spawnSync(command, args, { cwd: process.cwd(), env, stdio: 'inherit' });
  if (run.error) {
    console.error(run.error.message);
    process.exit(1);
  }
  if (run.status !== 0) process.exit(run.status || 1);
}
if (!existsSync(join(output, 'session.json'))) {
  console.error('The instrumented scan did not leave its session.json.');
  process.exit(1);
}
