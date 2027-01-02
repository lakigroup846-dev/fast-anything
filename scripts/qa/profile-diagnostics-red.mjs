import { spawnSync } from 'node:child_process';

// Explicitly requested RED evidence and the final production-artifact replay.
// Unlike `npm test`, this never appends a successful command after a failed test.
console.log('[HEAVY] focus-diagnostic-red: fresh worker + dist, serial focused contract.');
const env = { ...process.env, CARGO_NET_OFFLINE: 'true', TERM: 'dumb', NO_COLOR: '1' };
// RUSTUP_TOOLCHAIN is what this host's rustup proxy reads; RUST_TOOLCHAIN is
// overridden by its outer environment. Both artifacts must share one revision.
env.RUSTUP_TOOLCHAIN ||= '1.101.0';
delete env.RUST_TOOLCHAIN;
for (const [label, command, args] of [
  ['BUILD', 'npm', ['run', 'build']],
  ['TEST', process.execPath, ['--test', '--test-concurrency=1', 'tests/v5-profile-diagnostics.test.mjs']],
]) {
  console.log(`[HEAVY] focus-diagnostic-red ${label}: ${command} ${args.join(' ')}`);
  const run = spawnSync(command, args, { cwd: process.cwd(), env, stdio: 'inherit' });
  if (run.error) {
    console.error(`[HEAVY] focus-diagnostic-red ${label} launch failed: ${run.error.message}`);
    process.exitCode = 1;
    process.exit();
  }
  console.log(
    `[HEAVY] focus-diagnostic-red ${label} exit=${run.status ?? 'SIGNALLED'}; signal=${run.signal ?? 'none'}`,
  );
  if (run.status !== 0) process.exit(run.status ?? 1);
}
