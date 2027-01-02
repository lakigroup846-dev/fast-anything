import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { parseDocument } from 'yaml';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { focusProblem } from '../dist/insights.js';

const focusDiagnosticsEnv = 'FA_PROFILE_DIAGNOSTICS';
import { Engine } from '../dist/engine.js';
import { readSession, saveProfileDiagnosticSession } from '../dist/session-storage.js';
import { symbolId } from '../dist/meta.js';

const require = createRequire(new URL('../crates/fa-lang-node/rt/probe.cjs', import.meta.url));
const probe = require.resolve('./probe.cjs');
const failedRead = 'the CPU profile could not be read';
const reportReadFailed = 'profile-report-read-failed';
const diagnostic = (report) => report.notes.filter((note) => note.startsWith('profile diagnostic '));

// The focus appendix is independently opt-in. A temporary inherited runner
// setting must not change the ordinary error contract of this process.
function focusWithDiagnostics(...args) {
  const previous = process.env[focusDiagnosticsEnv];
  process.env[focusDiagnosticsEnv] = '1';
  try {
    return focusProblem(...args);
  } finally {
    if (previous === undefined) delete process.env[focusDiagnosticsEnv];
    else process.env[focusDiagnosticsEnv] = previous;
  }
}

// Test-only Inspector responses, fed to the real production probe. These are
// synthetic known cases, not failing macOS observations or a sampling/oracle fix.
function inspector(mode, script, many = false) {
  const targets = Array.from({ length: many ? 11 : 1 }, (_, i) => ({
    id: i + 2,
    callFrame: {
      functionName: many ? `target${i}` : 'target',
      url: pathToFileURL(script).href,
      lineNumber: i,
      columnNumber: 0,
    },
  }));
  return `require('node:inspector').Session = class {
    connect() {}
    disconnect() {}
    post(method, params, callback) {
      const cb = callback || params;
      if (method === 'Profiler.start' && ${JSON.stringify(mode === 'stopped')}) {
        if (typeof cb === 'function') cb(new Error('PRIVATE start arguments; do not report'));
      }
      if (method === 'Profiler.stop') {
        if (${JSON.stringify(mode === 'stopped')}) {
          if (typeof cb === 'function') cb(new Error('PRIVATE stop arguments; do not report'));
        } else if (${JSON.stringify(mode === 'thrown')}) {
          throw new Error('PRIVATE stop exception arguments; do not report');
        } else if (${JSON.stringify(mode === 'readError')}) {
          if (typeof cb === 'function') cb(new Error('PRIVATE read arguments; do not report'));
          else throw new Error('PRIVATE read arguments; do not report');
        } else {
          const profile = { nodes: [{ id: 1, callFrame: { functionName: '(root)', url: '' }, children: ${JSON.stringify(targets.map((n) => n.id))} }, ...${JSON.stringify(targets)}], samples: ${JSON.stringify(mode === 'populated' ? targets.map((n) => n.id) : [])}, timeDeltas: ${JSON.stringify(mode === 'populated' ? [2000, 2000] : [])} };
          if (typeof cb === 'function') cb(null, { profile });
        }
      }
    }
  };`;
}

// This follows the existing test-only Inspector substitute in the Node profile
// accuracy suite. Normal start/setSamplingInterval callbacks remain ordinary.
function replayProbe(mode, enabled = false, many = false, interval_s = 0.002) {
  const cwd = mkdtempSync(join(tmpdir(), 'fa-profile-diagnostics-'));
  writeFileSync(join(cwd, 'lib.cjs'), 'function target() { return 1; }\nmodule.exports = { target };\n');
  const substitute = `
    const base = (() => { ${inspector(mode, join(cwd, 'lib.cjs'), many)} return require('node:inspector').Session; })();
    require('node:inspector').Session = class extends base {
      post(method, params, callback) {
        if (['Profiler.enable', 'Profiler.setSamplingInterval'].includes(method)) {
          const cb = callback || params;
          if (typeof cb === 'function') cb(null, {});
        }
        else super.post(method, params, callback);
      }
    };
    require(${JSON.stringify(probe)});
    require(${JSON.stringify(join(cwd, 'lib.cjs'))}).target();
  `;
  const spec = join(cwd, 'spec.json');
  writeFileSync(spec, JSON.stringify({ mode: 'profile', root: cwd, out_dir: cwd, interval_s, io: false }));
  const run = spawnSync(process.execPath, ['--unhandled-rejections=strict', '-e', substitute], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      FAST_PROBE_SPEC: spec,
      FAST_PROBE_PROFILE_DIAGNOSTICS: enabled ? '1' : '',
      FAST_PROBE_DEBUG: '',
      NODE_OPTIONS: '',
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  const report = JSON.parse(readFileSync(join(cwd, `probe-${run.pid}.json`), 'utf8'));
  rmSync(cwd, { recursive: true, force: true });
  assert.ok(!JSON.stringify(report).includes('PRIVATE'));
  assert.ok(!JSON.stringify(report).includes('arguments'));
  return report;
}

function gitFixture(t) {
  const box = mkdtempSync(join(tmpdir(), 'fa-diagnostic-project-'));
  const root = join(box, 'project');
  t.after(() => rmSync(box, { recursive: true, force: true }));
  mkdirSync(root);
  writeFileSync(
    join(root, 'lib.cjs'),
    'function target() { return 1; }\nfor (let i = 0; i < 100; i++) target();\n',
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'diagnostic-fixture', private: true, scripts: { bench: 'node lib.cjs' } }),
  );
  for (const args of [
    ['init', '--quiet'],
    ['add', 'lib.cjs', 'package.json'],
    [
      '-c',
      'user.name=Diagnostic Fixture',
      '-c',
      'user.email=fixture@invalid.example',
      'commit',
      '--quiet',
      '-m',
      'fixture',
    ],
  ]) {
    const git = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
  }
  return { root, box };
}

// Structural validation only; this does not claim that macOS has run.
test('the targeted macOS workflow repeats the unchanged oracle and retains only its session', (t) => {
  const parsed = parseDocument(
    readFileSync(new URL('../.github/workflows/macos-profiler-diagnostics.yml', import.meta.url), 'utf8'),
  );
  assert.deepEqual(parsed.errors, []);
  const workflow = parsed.toJS();
  assert.deepEqual(Object.keys(workflow.on), ['pull_request']);
  assert.deepEqual(workflow.on.pull_request.branches, ['main', 'chore/upgrade-fast-anything-4-5']);
  assert.equal(workflow.on.workflow_dispatch, undefined);
  assert.doesNotMatch(
    readFileSync(new URL('../.github/workflows/macos-profiler-diagnostics.yml', import.meta.url), 'utf8'),
    /workflow_dispatch/,
  );
  const steps = workflow.jobs['instrumented-original-verdict'].steps;
  assert.equal(Object.keys(workflow.jobs).length, 1);
  assert.equal(workflow.permissions.contents, 'read');
  const job = workflow.jobs['instrumented-original-verdict'];
  assert.equal(job['runs-on'], 'macos-26-intel');
  assert.equal(job['timeout-minutes'], 20);
  assert.equal(job.if, "github.event.pull_request.head.ref == 'diagnostics/pr5-macos-profiler-focus'");
  assert.equal(job.env.FAST_PROBE_PROFILE_DIAGNOSTICS, '1');
  assert.equal(job.env.FAST_PROBE_PROFILE_DIAGNOSTICS_DIR, '${{ github.workspace }}/diagnostic');
  assert.equal(job.env[focusDiagnosticsEnv], undefined, 'the early guard must not inherit this flag');
  assert.equal(job.env.CARGO_NET_OFFLINE, 'true');
  for (const step of steps.filter((step) => step.uses)) assert.match(step.uses, /@[a-f0-9]{40}\b/);
  const nodeStep = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.equal(nodeStep?.with['node-version-file'], '.node-version');
  assert.equal(nodeStep?.with['node-version'], undefined);
  assert.equal(
    readFileSync(new URL('../.node-version', import.meta.url), 'utf8').trim(),
    '26.15.1',
    'The exact source file version is disclosed; local Node 24.24 is only a separate control.',
  );
  const earlyGuard = steps.find(
    (step) => step.run === 'node scripts/qa/profile-diagnostics-repeat.mjs --check-environment',
  );
  assert.ok(earlyGuard);
  assert.equal(earlyGuard.env?.[focusDiagnosticsEnv], undefined);
  assert.ok(
    steps.some((step) =>
      step.run?.includes('fc5d7b146f39b21b45eda21317d8a3b020ac9f73e76b42551a56d489282ea2fb'),
    ),
  );
  const instrumented = steps.at(-2);
  assert.equal(instrumented.run, 'node scripts/qa/profile-diagnostics-repeat.mjs');
  assert.equal(instrumented.env?.[focusDiagnosticsEnv], undefined);
  const repeatSource = readFileSync(
    new URL('../scripts/qa/profile-diagnostics-repeat.mjs', import.meta.url),
    'utf8',
  );
  const parentGuard = repeatSource.indexOf('for (const [name, value] of Object.entries(process.env))');
  const trustedFork = repeatSource.indexOf("FA_PROFILE_DIAGNOSTICS: '1',");
  assert.ok(parentGuard >= 0, 'the unchanged runner rejects inherited profiler injection');
  assert.ok(trustedFork > parentGuard, 'only the trusted fork receives the focus opt-in after the guard');
  assert.strictEqual(
    steps.filter((step) => step.run === 'cargo fetch --locked').at(-1).env.CARGO_NET_OFFLINE,
    'false',
  );
  const artifact = steps.at(-1);
  assert.match(artifact.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
  assert.equal(artifact.if, '${{ !cancelled() }}');
  assert.equal(artifact.with.path, 'diagnostic/session.json');
  assert.equal(artifact.with['retention-days'], 7);
  assert.equal(artifact.with['if-no-files-found'], 'error');
  const clean = {
    PATH: process.env.PATH,
    GITHUB_WORKSPACE: process.cwd(),
    FAST_PROBE_PROFILE_DIAGNOSTICS: '1',
    FAST_PROBE_PROFILE_DIAGNOSTICS_DIR: join(process.cwd(), 'diagnostic'),
  };
  const accepted = spawnSync(
    process.execPath,
    ['scripts/qa/profile-diagnostics-repeat.mjs', '--check-environment'],
    { env: clean, encoding: 'utf8' },
  );
  assert.equal(accepted.status, 0, accepted.stderr);
  for (const variable of [
    'FAST_ANYTHING_HOME',
    'FAST_PROBE_SPEC',
    'FAST_PROBE_PROFILE_DIAGNOSTICS_DIR',
    focusDiagnosticsEnv,
  ]) {
    const refused = spawnSync(
      process.execPath,
      ['scripts/qa/profile-diagnostics-repeat.mjs', '--check-environment'],
      {
        env: { ...clean, [variable]: variable.endsWith('_DIR') ? '../PRIVATE-EXPORT' : 'PRIVATE-VALUE' },
        encoding: 'utf8',
      },
    );
    assert.notEqual(refused.status, 0, `Must reject inherited ${variable}`);
    assert.match(refused.stderr, new RegExp(variable));
    assert.doesNotMatch(refused.stderr + refused.stdout, /PRIVATE-(?:VALUE|EXPORT)/);
  }
  const guardedCwd = mkdtempSync(join(tmpdir(), 'fa-profile-parent-guard-'));
  t.after(() => rmSync(guardedCwd, { recursive: true, force: true }));
  const rejectedParent = spawnSync(
    process.execPath,
    [resolve('scripts/qa/profile-diagnostics-repeat.mjs')],
    {
      cwd: guardedCwd,
      env: {
        ...clean,
        GITHUB_WORKSPACE: guardedCwd,
        FAST_PROBE_PROFILE_DIAGNOSTICS_DIR: join(guardedCwd, 'diagnostic'),
        [focusDiagnosticsEnv]: 'PRIVATE-VALUE',
      },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.equal(rejectedParent.status, 1, rejectedParent.stderr);
  assert.match(rejectedParent.stderr, new RegExp(focusDiagnosticsEnv));
  assert.doesNotMatch(rejectedParent.stderr + rejectedParent.stdout, /PRIVATE-VALUE|\[HEAVY\]/);
});

test('explicit instrumented repetition keeps the existing sanitized session without changing the verdict test', async (t) => {
  const { root, box } = gitFixture(t);
  const output = join(box, 'diagnostic');
  mkdirSync(output);
  const keys = [
    'NODE_OPTIONS',
    'FAST_PROBE_PROFILE_DIAGNOSTICS',
    'FAST_PROBE_PROFILE_DIAGNOSTICS_DIR',
    focusDiagnosticsEnv,
    'NODE_TEST_CONTEXT',
    'FAST_ANYTHING_HOME',
  ];
  const old = new Map(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  writeFileSync(join(root, 'inspector.cjs'), inspector('readError', join(root, 'lib.cjs')));
  process.env.NODE_OPTIONS = `--require=${join(root, 'inspector.cjs')}`;
  process.env.FAST_PROBE_PROFILE_DIAGNOSTICS = '1';
  process.env.FAST_PROBE_PROFILE_DIAGNOSTICS_DIR = output;
  process.env[focusDiagnosticsEnv] = '1';
  process.env.NODE_TEST_CONTEXT = '';
  process.env.FAST_ANYTHING_HOME = join(box, 'home');
  const engine = new Engine(root);
  const { session } = await engine.execute('scan', { argv: [process.execPath, 'lib.cjs'] });
  const ordinary = engine.vault.load(session);
  const ordinaryBytes = JSON.stringify(ordinary);
  const saved = readSession(output);
  assert.ok(saved, 'explicit diagnostic repetition must retain the existing saved-session artifact');
  assert.equal(saved.id, session);
  assert.equal(saved.root, undefined);
  assert.equal(saved.request, undefined);
  assert.equal(saved.execution, undefined);
  assert.deepEqual(Object.keys(saved).sort(), ['created', 'id', 'scan']);
  assert.equal(JSON.stringify(ordinary), ordinaryBytes);
  const scan = saved.scan;
  assert.ok(scan.notes.some((note) => note.startsWith(failedRead)));
  assert.ok(scan.notes.some((note) => note.startsWith('profile diagnostic stage=raw-unavailable;')));
  const artifact = JSON.stringify(saved);
  assert.ok(!artifact.includes('PRIVATE'));
  assert.ok(!artifact.includes(root), 'the artifact must not retain absolute project paths');
  assert.ok(!artifact.includes(box), 'the artifact must not retain temporary state paths');
  assert.ok(!Object.hasOwn(saved, 'profile'), 'no raw V8 profile may be persisted');
  const message = focusProblem(scan, 'lib.cjs::unique', 0);
  assert.ok(
    message.startsWith(
      'No measured function matches --focus lib.cjs::unique. Write it as path::function. ',
    ),
  );
  assert.ok(message.includes('profile read failed'));
  assert.ok(message.includes('stage=raw-unavailable'), JSON.stringify({ notes: scan.notes, message }));

  // Exercise the projection itself with explicit private fields, malformed raw
  // identities and more rows than the eight-row human-appendix cap.
  const hostile = {
    ...ordinary,
    root,
    request: { argv: [process.execPath, '--PRIVATE-ARGUMENT'] },
    execution: { argv: [process.execPath, '--PRIVATE-EXECUTION'] },
    scan: {
      ...ordinary.scan,
      command: root,
      workload: box,
      notes: [
        'unrelated PRIVATE exception ' + root,
        failedRead + ': PRIVATE suffix ' + root,
        'profile diagnostic stage=raw-identity; identity="' +
          root +
          '/secret.cjs:1:hidden"; samples=0; known=not-yet-determined',
        'profile diagnostic stage=raw-identity; identity="../PRIVATE-TRAVERSAL:1:hidden"; samples=0; known=not-yet-determined',
        'profile diagnostic stage=raw-identity; identity="%2Ftmp%2FA-PRIVATE-ENCODED:1:hidden"; samples=0; known=not-yet-determined',
        'profile diagnostic stage=raw-identity; identity="file:///tmp/A-PRIVATE-URI:1:hidden"; samples=0; known=not-yet-determined',
        'profile diagnostic stage=raw-identity; identity="lib.cjs:1:target"; samples=0; known=not-yet-determined',
      ],
      issues: [{ title: root, evidence: [{ label: 'PRIVATE', value: box }] }],
      hot: Array.from({ length: 11 }, (_, i) => ({
        symbol: { file: join(root, `${i}.cjs`), name: `target${i}`, line: i + 1 },
        self: 0,
        total: 0,
        share: 0,
        calls: null,
        distinct: null,
        pure: true,
        known: false,
        ...(i === 1 ? { sampled: false } : {}),
      })),
    },
  };
  saveProfileDiagnosticSession(output, hostile);
  const exported = readSession(output);
  assert.equal(exported.scan.hot.length, 11, 'no measured hot row is silently truncated');
  assert.deepEqual(
    exported.scan.hot.map((h) => h.symbol.file),
    Array(11).fill('(unresolved)'),
  );
  assert.deepEqual(exported.scan.issues, []);
  assert.equal(exported.scan.command, '');
  assert.equal(exported.scan.workload, '');
  assert.ok(exported.scan.notes.includes(failedRead));
  assert.ok(exported.scan.notes.some((note) => note.includes('identity="lib.cjs:1:target"')));
  assert.equal(exported.scan.notes.filter((note) => note.includes('stage=raw-identity')).length, 1);
  const boundedArtifact = JSON.stringify(exported);
  for (const privateText of ['PRIVATE', root, box, process.execPath, 'raw-identity; identity="/'])
    assert.equal(boundedArtifact.includes(privateText), false, `Artifact leaks ${privateText}`);
  assert.equal(JSON.stringify(ordinary), ordinaryBytes);
  assert.equal(
    JSON.stringify(engine.vault.load(session)),
    ordinaryBytes,
    'the ordinary persisted session is not sanitized, reordered or rewritten',
  );
  // A hot-row URI or percent-encoded path must not bypass sourceIdentity's
  // textual absolute-path defense. Preserve its measured row, redact the file.
  for (const file of ['file:///tmp/A-PRIVATE-URI.cjs', '%2Ftmp%2FA-PRIVATE-ENCODED.cjs']) {
    saveProfileDiagnosticSession(output, {
      ...ordinary,
      scan: {
        ...ordinary.scan,
        hot: [{ ...ordinary.scan.hot[0], symbol: { file, name: 'target', line: 1 } }],
      },
    });
    const uri = readSession(output);
    assert.equal(uri.scan.hot.length, 1, 'redaction must not remove measured functions');
    assert.equal(uri.scan.hot[0].symbol.file, '(unresolved)');
    assert.equal(JSON.stringify(uri).includes('A-PRIVATE'), false);
  }
});

// The same public scan workload takes the real Node probe, Rust merge, source
// graph, JSON serialization path, and production focus-error selection.
function replayScan(
  t,
  {
    mode = 'empty',
    enabled = false,
    corruptReport = false,
    scriptAlias = false,
    differentTarget = false,
  } = {},
) {
  const state = mkdtempSync(join(tmpdir(), 'fa-replay-diagnostics-'));
  const base = join(state, 'project');
  const workload = scriptAlias ? 'alias.cjs' : 'lib.cjs';
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(base);
  if (scriptAlias) symlinkSync('lib.cjs', join(base, workload));
  if (differentTarget) writeFileSync(join(base, 'different.cjs'), 'module.exports = 1;\n');
  writeFileSync(
    join(base, 'lib.cjs'),
    'function target() { return 1; }\nfor (let i = 0; i < 100; i++) target();\n',
  );
  writeFileSync(
    join(base, 'package.json'),
    JSON.stringify({ name: 'diagnostic-fixture', private: true, scripts: { bench: 'node lib.cjs' } }),
  );
  writeFileSync(join(state, 'inspector.cjs'), inspector(mode, join(base, 'lib.cjs')));
  let reportIo = '';
  if (corruptReport) {
    // External probe-report IO boundary only: the real Node probe serializes
    // its report, then this controlled fixture corrupts those bytes on disk.
    // Do not mock Rust, the worker, profile merging or focus selection.
    reportIo = ` --require=${join(state, 'corrupt-report.cjs')}`;
    writeFileSync(
      join(state, 'corrupt-report.cjs'),
      `const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      // Existing NODE_OPTIONS precede the real probe's --require. Intercept
      // only the real atomic rename, after its JSON bytes have been serialized.
      const renameSync = fs.renameSync.bind(fs);
      let corrupted = false;
      fs.renameSync = (from, to) => {
        renameSync(from, to);
        if (corrupted || path.basename(to) !== 'probe-' + process.pid + '.json') return;
        // The workload may launch the same file through its canonical name.
        // Resolve test-side symlink spellings; the intended script is still required.
        const script = process.argv[1];
        const target = process.env.FA_DIAGNOSTIC_CORRUPT_TARGET;
        if (!script || !target) return;
        if (fs.realpathSync(path.resolve(script)) !== fs.realpathSync(target)) return;
        if (!process.env.FAST_PROBE_SPEC) return;
        const spec = JSON.parse(fs.readFileSync(process.env.FAST_PROBE_SPEC, 'utf8'));
        if (spec.mode !== 'profile' || !(spec.interval_s > 0) || path.dirname(to) !== spec.out_dir) return;
        assert.doesNotThrow(() => JSON.parse(fs.readFileSync(to, 'utf8')), 'the real probe must write valid JSON before controlled corruption');
        fs.writeFileSync(to, 'PRIVATE malformed probe report');
        fs.writeFileSync(process.env.FA_DIAGNOSTIC_CORRUPTION_OBSERVED, 'report-corrupted=1');
        corrupted = true;
      };\n`,
    );
  }
  for (const args of [
    ['init', '--quiet'],
    ['add', 'lib.cjs', 'package.json'],
    [
      '-c',
      'user.name=Diagnostic Fixture',
      '-c',
      'user.email=fixture@invalid.example',
      'commit',
      '--quiet',
      '-m',
      'fixture',
    ],
  ]) {
    const git = spawnSync('git', args, { cwd: base, encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
  }
  const result = spawnSync(resolve('bin/fa-worker'), [], {
    input: JSON.stringify({
      op: 'scan',
      base,
      state,
      argv: [process.execPath, workload],
      workload: 'adhoc',
    }),
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: `--require=${join(state, 'inspector.cjs')}${reportIo}`,
      FAST_PROBE_DEBUG: '1',
      FAST_PROBE_PROFILE_DIAGNOSTICS: enabled ? '1' : '',
      [focusDiagnosticsEnv]: enabled ? '1' : '',
      FA_DIAGNOSTIC_CORRUPT_TARGET: join(base, differentTarget ? 'different.cjs' : 'lib.cjs'),
      FA_DIAGNOSTIC_CORRUPTION_OBSERVED: join(state, 'report-corruption-observed'),
      NODE_TEST_CONTEXT: '',
      NO_COLOR: '1',
      TERM: 'dumb',
    },
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return { scan: JSON.parse(result.stdout), state };
}

test('synthetic read failure and empty samples have distinct bounded diagnostics', () => {
  for (const mode of ['stopped', 'empty']) {
    const ordinary = replayProbe(mode);
    assert.equal(diagnostic(ordinary).length, 0, 'the diagnostic summary is opt-in');
  }
  const failed = replayProbe('stopped', true);
  assert.ok(failed.notes.some((note) => note.startsWith(failedRead)));
  assert.ok(diagnostic(failed).some((note) => /^profile diagnostic stage=raw-unavailable;/.test(note)));
  const empty = replayProbe('empty', true);
  assert.ok(!empty.notes.some((note) => note.startsWith(failedRead)));
  assert.ok(
    diagnostic(empty).some((note) =>
      /^profile diagnostic stage=raw-empty; kind=profile; interval_ms=2; samples=0; nodes=2;/.test(note),
    ),
  );
  assert.ok(diagnostic(empty).every((note) => note.includes('known=not-yet-determined')));
  // An explicit diagnostic cannot turn an unrequested profile into an ordinary
  // raw-stage observation. Keep the requested-sampling oracle's notes empty.
  const unrequested = replayProbe('empty', true, false, 0);
  assert.equal(diagnostic(unrequested).length, 0);
});

test('opt-in raw identities are bounded and read-stage known stays undetermined', () => {
  const stopped = replayProbe('stopped', true);
  assert.ok(diagnostic(stopped).some((note) => /^profile diagnostic stage=raw-unavailable;/.test(note)));
  const thrown = replayProbe('thrown', true);
  assert.ok(diagnostic(thrown).some((note) => /^profile diagnostic stage=raw-unavailable;/.test(note)));
  const readError = replayProbe('readError', true);
  assert.ok(readError.notes.some((note) => note.startsWith(failedRead)));
  assert.ok(diagnostic(readError).some((note) => /^profile diagnostic stage=raw-unavailable;/.test(note)));
  const empty = replayProbe('empty', true, true);
  assert.equal(diagnostic(empty).filter((note) => note.includes('stage=raw-identity;')).length, 8);
  const rawIdentities = diagnostic(empty).filter((note) => note.includes('stage=raw-identity;'));
  assert.ok(
    rawIdentities.every((note) =>
      /identity="[^"\\\r\n]+"; samples=0; known=not-yet-determined$/.test(note),
    ),
  );
  // V8's synthetic names are qualified by the production source wrapper; do
  // not duplicate its naming algorithm or claim a different source function.
  assert.ok(
    rawIdentities.some((note) => note.includes('identity="lib.cjs:')),
    JSON.stringify(diagnostic(empty)),
  );
  assert.ok(diagnostic(empty).some((note) => /raw identities omitted=3/.test(note)));
  assert.equal(diagnostic(empty).filter((note) => note.includes('kind=profile')).length, 1);
});

for (const [mode, stage] of [
  ['empty', 'raw-empty'],
  ['readError', 'raw-unavailable'],
]) {
  test(`real worker preserves synthetic ${stage} through Rust merge and focus selection`, (t) => {
    const { scan: ordinary } = replayScan(t, { mode });
    assert.equal(
      ordinary.notes.some((note) => note.startsWith('profile diagnostic ')),
      false,
      'ordinary profiles retain their existing notes',
    );
    const { scan } = replayScan(t, { mode, enabled: true });
    if (mode === 'readError') assert.ok(scan.notes.some((note) => note.startsWith(failedRead)));
    assert.ok(
      scan.notes.some((note) => note.startsWith(`profile diagnostic stage=${stage};`)),
      'synthetic replay notes (not macOS data): ' + JSON.stringify(scan.notes),
    );
    assert.ok(!scan.notes.some((note) => note.includes('PRIVATE')));
    const before = JSON.stringify(scan);
    const ordinaryMessage = focusProblem(scan, 'lib.cjs::missing', 0);
    assert.equal(ordinaryMessage.includes('Profiler diagnostics:'), false, 'the focus appendix is opt-in');
    const message = focusWithDiagnostics(scan, 'lib.cjs::missing', 0);
    assert.equal(JSON.stringify(scan), before);
    assert.ok(
      message.includes(
        'No measured function matches --focus lib.cjs::missing. Write it as path::function. This scan measured no function that can be edited. Try a longer command that exercises application code.',
      ),
    );
    assert.equal((message.match(/Profiler diagnostics:/g) ?? []).length, 1);
    assert.equal((message.match(new RegExp(`stage=${stage};`, 'g')) ?? []).length, 1);
    assert.ok(message.includes('hot absent; hot_rows=0'));
    if (mode === 'readError') assert.ok(message.includes('profile read failed'));
    assert.ok(!message.includes('Synthetic unrelated warning'));
    assert.ok(!message.includes('PRIVATE'));
    assert.ok(!scan.notes.includes(reportReadFailed));
    assert.ok(!message.includes(reportReadFailed));
  });
}

test('real worker distinguishes a corrupted probe report from raw-unavailable and valid empty profiles', (t) => {
  const ordinaryRun = replayScan(t, { corruptReport: true });
  const ordinary = ordinaryRun.scan;
  assert.equal(
    readFileSync(join(ordinaryRun.state, 'report-corruption-observed'), 'utf8'),
    'report-corrupted=1',
    'the ordinary control also needs one real, externally corrupted report',
  );
  // Preserve the existing ordinary problem, including its original decoder
  // text for normal runs. Only typed diagnostics and the export are sanitized.
  assert.ok(
    ordinary.notes.find((note) => note.includes('the probe report') && note.includes('could not be read')),
  );
  assert.ok(!ordinary.notes.includes(reportReadFailed));
  assert.ok(!focusProblem(ordinary, 'lib.cjs::unique', 0).includes('Profiler diagnostics:'));

  const { scan, state } = replayScan(t, { enabled: true, corruptReport: true });
  // Synthetic corruption of the actual target's probe-report file, not macOS evidence.
  assert.equal(
    readFileSync(join(state, 'report-corruption-observed'), 'utf8'),
    'report-corrupted=1',
    'the controlled external IO hook must actually corrupt the target report',
  );
  assert.deepEqual(ordinary.hot, []);
  assert.deepEqual(scan.hot, [], 'a failed report must not invent measured functions');
  assert.equal(
    scan.notes.some((note) => note.startsWith('profile diagnostic stage=raw-')),
    false,
    'a corrupt target report must not be registered as valid raw-empty/raw-populated evidence',
  );
  assert.ok(scan.notes.includes(reportReadFailed), JSON.stringify(scan.notes));
  const message = focusWithDiagnostics(scan, 'lib.cjs::unique', 0);
  assert.ok(message.includes(reportReadFailed));
  assert.ok(!message.includes('the probe report'), 'the focus marker has no raw problem or filename');
  assert.ok(!message.includes('expected value at line'), 'the focus marker has no raw decoder message');
  const output = join(state, 'diagnostic');
  mkdirSync(output);
  saveProfileDiagnosticSession(output, { id: 'report-failure', created: 1, scan });
  const saved = readSession(output);
  assert.deepEqual(saved.scan.notes, [reportReadFailed]);
  assert.equal(
    saved.scan.notes.some((note) => note.startsWith('profile diagnostic stage=raw-')),
    false,
    'the report-corrupt fixture must not accidentally be treated as another synthetic raw stage',
  );
  const artifact = JSON.stringify(saved);
  for (const privateText of ['PRIVATE', state, 'the probe report', 'probe-', 'expected value at line'])
    assert.equal(artifact.includes(privateText), false, `report artifact leaks ${privateText}`);

  const emptyRun = replayScan(t, { enabled: true });
  const empty = emptyRun.scan;
  assert.equal(existsSync(join(emptyRun.state, 'report-corruption-observed')), false);
  assert.ok(empty.notes.some((note) => note.startsWith('profile diagnostic stage=raw-empty;')));
  assert.ok(!empty.notes.includes(reportReadFailed), 'valid empty is not a report read failure');
  assert.ok(!focusWithDiagnostics(empty, 'lib.cjs::unique', 0).includes(reportReadFailed));
  const unavailableRun = replayScan(t, { mode: 'readError', enabled: true });
  const unavailable = unavailableRun.scan;
  assert.equal(existsSync(join(unavailableRun.state, 'report-corruption-observed')), false);
  assert.ok(unavailable.notes.some((note) => note.startsWith('profile diagnostic stage=raw-unavailable;')));
  assert.ok(!unavailable.notes.includes(reportReadFailed), 'raw-unavailable is not a report read failure');
});

test('real report corruption accepts only the same underlying workload, including an alias', (t) => {
  const aliasedRun = replayScan(t, { enabled: true, corruptReport: true, scriptAlias: true });
  assert.equal(
    readFileSync(join(aliasedRun.state, 'report-corruption-observed'), 'utf8'),
    'report-corrupted=1',
    'the alias and the real workload name must identify the same actual script',
  );
  assert.ok(aliasedRun.scan.notes.includes(reportReadFailed));
  assert.ok(focusWithDiagnostics(aliasedRun.scan, 'lib.cjs::unique', 0).includes(reportReadFailed));

  const differentRun = replayScan(t, { enabled: true, corruptReport: true, differentTarget: true });
  assert.equal(
    existsSync(join(differentRun.state, 'report-corruption-observed')),
    false,
    'an existing but different script must never be corrupted',
  );
  assert.ok(
    differentRun.scan.notes.some((note) => note.startsWith('profile diagnostic stage=raw-')),
    'the non-target workload must retain a real, valid probe report',
  );
  assert.ok(!differentRun.scan.notes.includes(reportReadFailed));
  assert.ok(!focusWithDiagnostics(differentRun.scan, 'lib.cjs::unique', 0).includes(reportReadFailed));
});

test('opt-in identities do not alter function mapping or unavailable call counters', () => {
  const ordinary = replayProbe('populated');
  const detailed = replayProbe('populated', true);
  assert.ok(
    diagnostic(detailed).some((note) => note.startsWith('profile diagnostic stage=raw-populated;')),
  );
  assert.equal(diagnostic(ordinary).length, 0);
  // Process IDs, imports and real wall/CPU usage legitimately differ between
  // runs; this is not a performance comparison or an exact two-process replay.
  const discovered = (report) =>
    report.functions.map(({ file, line, name, project, calls, distinct_args }) => ({
      file,
      line,
      name,
      project,
      calls,
      distinct_args,
    }));
  assert.deepEqual(discovered(detailed), discovered(ordinary));
});

test('post-merge unresolved source identities keep known and sampled states distinct', () => {
  const hot = Array.from({ length: 11 }, (_, i) =>
    Object.freeze({
      symbol: Object.freeze({
        file: i === 0 ? 'lib.cjs' : `lib-${i}.cjs`,
        line: i + 1,
        name: i === 0 ? 'unique[]' : `first${i}`,
      }),
      self: i === 0 ? 0 : 0.1,
      total: 0.1,
      share: 0.01,
      calls: i === 1 ? null : i,
      pure: true,
      known: i > 2,
      ...(i === 1 ? { sampled: false } : {}),
    }),
  );
  const scan = Object.freeze({
    level: 'replay',
    hot: Object.freeze([...hot.slice(0, 3)]),
    issues: Object.freeze([]),
    notes: Object.freeze([failedRead + ' original guidance', 'Synthetic unrelated warning']),
    files: 1,
  });
  Object.freeze(scan.hot);
  const before = JSON.stringify(scan);
  assert.equal(
    focusProblem(scan, 'lib.cjs::unique', 0).includes('Profiler diagnostics:'),
    false,
    'an inherited scan note cannot opt in the focus appendix by itself',
  );
  const message = focusWithDiagnostics(scan, 'lib.cjs::unique', 0);
  assert.equal(JSON.stringify(scan), before);
  assert.ok(
    message.includes(
      `The profiler sampled ${symbolId(hot[0].symbol)} but could not match it to editable source. Check whether the command runs a bundle or generated code. Try scanning the original source or use --whole to compare the entire command.`,
    ),
  );
  assert.ok(message.includes('Profiler diagnostics:'));
  assert.ok(message.includes('profile read failed'));
  assert.ok(message.includes('hot_rows=3; known=false=3'));
  assert.ok(message.includes(`identity="${symbolId(hot[0].symbol)}"`));
  assert.ok(message.includes(`identity="${symbolId(hot[1].symbol)}"`));
  assert.ok(message.includes('sampled=false'));
  assert.ok(message.includes('calls=unavailable'));
  assert.ok(!message.includes('hot identities omitted'));
  assert.equal((message.match(/identity=/g) || []).length, 3);
  assert.ok(!message.includes('Synthetic unrelated warning'));
  assert.ok(!message.includes('PRIVATE'));
  const partial = focusWithDiagnostics({ ...scan, notes: [], hot: hot.slice(0, 1) }, 'lib.cjs::unique', 0);
  assert.ok(partial.includes('known=false=1'));
  const bounded = focusWithDiagnostics(
    { ...scan, notes: [], hot: hot.map((h) => ({ ...h, known: false })) },
    'lib.cjs::unique',
    0,
  );
  assert.equal((bounded.match(/identity=/g) || []).length, 8);
  assert.ok(bounded.includes('hot identities omitted=3'));
});

test('opt-in all-hot identities include actual known states and exact eight-row omissions', () => {
  const hot = Array.from({ length: 11 }, (_, i) =>
    Object.freeze({
      symbol: Object.freeze({
        file: i === 0 ? 'lib.cjs' : `lib-${i}.cjs`,
        line: i + 1,
        name: i === 0 ? 'unique[]' : `first${i}`,
      }),
      self: 0.1,
      total: 0.1,
      share: 0.01,
      calls: i === 1 ? null : i,
      pure: true,
      known: i >= 3,
      ...(i === 1 ? { sampled: false } : {}),
    }),
  );
  const scan = Object.freeze({
    level: 'replay',
    hot: Object.freeze(hot),
    issues: Object.freeze([]),
    notes: Object.freeze([]),
    files: 11,
  });
  const before = JSON.stringify(scan);
  assert.ok(!focusProblem(scan, 'lib.cjs::unique', 0).includes('Profiler diagnostics:'));
  const message = focusWithDiagnostics(scan, 'lib.cjs::unique', 0);
  assert.equal(JSON.stringify(scan), before);
  assert.ok(message.includes('hot_rows=11; known=false=3; known=true=8'));
  assert.ok(message.includes('hot identities omitted=3'), '11 source-order rows minus the cap of eight');
  // Independently known expected rows: the first three are unresolved and
  // rows four through eight resolve to known source. The last three are omitted.
  assert.equal(symbolId(hot[0].symbol), 'lib.cjs::unique[]');
  assert.deepEqual(
    message.split('\n').filter((line) => line.startsWith('stage=hot;')),
    hot
      .slice(0, 8)
      .map(
        (row, index) =>
          `stage=hot; identity="${symbolId(row.symbol)}"; known=${index >= 3}; sampled=${index === 1 ? 'false' : 'unknown'}; calls=${index === 1 ? 'unavailable' : index}`,
      ),
  );
  for (const absent of ['lib-8.cjs', 'lib-9.cjs', 'lib-10.cjs'])
    assert.ok(!message.includes(absent), 'only the bounded first eight rows may be appended');
});
