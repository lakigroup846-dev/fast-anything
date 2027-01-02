import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { Engine } from '../dist/engine.js';

// The capture of a scan that loses a function. The engine, the worker, the probe and V8 are real here.
// Only what V8 hands to the probe is changed, to make each loss happen on purpose. None of this is an
// observation of the macOS failure.
const focus = 'lib.mjs::unique';
const settings = [
  'FAST_ANYTHING_HOME',
  'FAST_PROBE_PROFILE_DIAGNOSTICS',
  'FAST_PROBE_PROFILE_DIAGNOSTICS_DIR',
  'FA_PROFILE_DIAGNOSTICS',
  'NODE_OPTIONS',
  'NODE_TEST_CONTEXT',
];

/** A project whose function takes long enough to be sampled on any machine, with the capture on or off. */
function project(t, { capture = true, lib = '', app = '' } = {}) {
  const box = mkdtempSync(join(tmpdir(), 'fa-failed-scan-'));
  const old = settings.map((name) => [name, process.env[name]]);
  t.after(() => {
    for (const [name, value] of old) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(box, { recursive: true, force: true });
  });
  for (const name of settings) delete process.env[name];
  const root = join(box, 'project');
  const dir = join(box, 'capture');
  mkdirSync(root);
  writeFileSync(
    join(root, 'lib.mjs'),
    'export function unique(n) {\n  let x = 0;\n  for (let i = 0; i < n; i++) x = (x + i * 7) % 1000003;\n  return x;\n}\n' +
      lib,
  );
  writeFileSync(
    join(root, 'app.mjs'),
    "import { unique } from './lib.mjs';\nlet n = 0;\nfor (let i = 0; i < 6; i++) n += unique(10_000_000);\nconsole.log(n);\n" +
      app,
  );
  process.env.FAST_ANYTHING_HOME = join(box, 'home');
  if (capture) {
    process.env.FAST_PROBE_PROFILE_DIAGNOSTICS = '1';
    process.env.FAST_PROBE_PROFILE_DIAGNOSTICS_DIR = dir;
    process.env.FA_PROFILE_DIAGNOSTICS = '1';
  }
  const engine = new Engine(root);
  return {
    box,
    dir,
    engine,
    /** Scans, and plans the function: the session and the error of the plan, if there was one. */
    async run(loss) {
      if (loss) {
        writeFileSync(join(box, loss + '.cjs'), lose(loss));
        process.env.NODE_OPTIONS = '--require=' + JSON.stringify(join(box, loss + '.cjs'));
      } else delete process.env.NODE_OPTIONS;
      const { session } = await engine.execute('scan', { argv: ['node', 'app.mjs'] });
      delete process.env.NODE_OPTIONS;
      const error = await engine.execute('prepare', { session, mode: 'native', focus }).then(
        () => null,
        (error) => error,
      );
      return { session, error };
    },
  };
}

// A real profile without the function: its samples go to the caller, as if V8 had never seen it. Or with the
// function sampled and no time after those samples, nor after the caller's, which the probe would give back
// to the function: the conversion then drops it.
const lose = (how) => `
  const inspector = require('node:inspector');
  const Real = inspector.Session;
  inspector.Session = class extends Real {
    post(method, params, callback) {
      if (method !== 'Profiler.stop') return super.post(method, params, callback);
      const done = typeof params === 'function' ? params : callback;
      return super.post(method, (error, result) => {
        const { profile } = result;
        const lost = new Set(profile.nodes.filter((n) => n.callFrame.functionName === 'unique').map((n) => n.id));
        const parent = new Map(profile.nodes.flatMap((n) => (n.children || []).map((c) => [c, n.id])));
        if (${JSON.stringify(how)} === 'collection') {
          profile.samples = profile.samples.map((id) => (lost.has(id) ? parent.get(id) : id));
          profile.nodes = profile.nodes.filter((n) => !lost.has(n.id));
          for (const n of profile.nodes) n.children = (n.children || []).filter((id) => !lost.has(id));
        } else {
          const callers = new Set([...lost].map((id) => parent.get(id)));
          profile.timeDeltas.push(0);
          profile.samples.forEach((id, i) => {
            if (lost.has(id) || callers.has(id)) profile.timeDeltas[i + 1] = 0;
          });
        }
        done(error, result);
      });
    }
  };`;

/** A program that ends after a few samples: the answer of V8's sampler is written here, one per run. */
function tiny(t, samples) {
  const box = mkdtempSync(join(tmpdir(), 'fa-failed-scan-short-'));
  const old = settings.map((name) => [name, process.env[name]]);
  t.after(() => {
    for (const [name, value] of old) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(box, { recursive: true, force: true });
  });
  for (const name of settings) delete process.env[name];
  const root = join(box, 'project');
  const dir = join(box, 'capture');
  const taken = join(box, 'taken');
  for (const path of [root, taken]) mkdirSync(path);
  writeFileSync(
    join(root, 'lib.mjs'),
    'export function unique(list) {\n  const out = [];\n  for (const x of list) if (!out.includes(x)) out.push(x);\n  return out;\n}\n',
  );
  writeFileSync(
    join(root, 'app.mjs'),
    "import { unique } from './lib.mjs';\nlet n = 0;\nfor (let i = 0; i < 61; i++) n += unique([1, 2, 1]).length;\nconsole.log(n);\n",
  );
  writeFileSync(join(box, 'sampler.cjs'), sampler(taken, samples));
  process.env.FAST_ANYTHING_HOME = join(box, 'home');
  process.env.NODE_OPTIONS = '--require=' + JSON.stringify(join(box, 'sampler.cjs').replaceAll('\\', '/'));
  process.env.FAST_PROBE_PROFILE_DIAGNOSTICS = '1';
  process.env.FAST_PROBE_PROFILE_DIAGNOSTICS_DIR = dir;
  process.env.FA_PROFILE_DIAGNOSTICS = '1';
  delete process.env.NODE_TEST_CONTEXT;
  const engine = new Engine(root);
  return {
    dir,
    taken,
    engine,
    async scan() {
      const { session } = await engine.execute('scan', { argv: ['node', 'app.mjs'] });
      const error = await engine.execute('prepare', { session, mode: 'native', focus }).then(
        () => null,
        (error) => error,
      );
      return { session, error };
    },
  };
}

// The sampler of tests/v5-short-profile.test.mjs: every sample stands for 2 ms, one list for each run.
const sampler = (taken, samples) => `
  const { readdirSync, writeFileSync } = require('node:fs');
  const { dirname, join } = require('node:path');
  const { pathToFileURL } = require('node:url');
  const run = readdirSync(${JSON.stringify(taken)}).length;
  const profile = () => {
    const all = ${JSON.stringify(samples)};
    const ids = { root: 1, other: 2, app: 3, unique: 4 };
    const seen = all[Math.min(run, all.length - 1)].map((where) => ids[where]);
    const at = (file) => pathToFileURL(join(dirname(process.argv[1]), file)).href;
    const node = (id, functionName, url, columnNumber, children) => ({
      id, callFrame: { functionName, url, lineNumber: 0, columnNumber }, children,
    });
    const found = seen.includes(4);
    return {
      nodes: [
        node(1, '(root)', '', -1, [2, 3]),
        node(2, '(program)', '', -1, []),
        node(3, '', at('app.mjs'), 0, found ? [4] : []),
        ...(found ? [node(4, 'unique', at('lib.mjs'), 22, [])] : []),
      ],
      samples: seen,
      timeDeltas: seen.map(() => 2000),
    };
  };
  require('node:inspector').Session = class {
    connect() {}
    disconnect() {}
    post(method, params, callback) {
      const done = typeof params === 'function' ? params : callback;
      if (method !== 'Profiler.stop') return done?.(null, {});
      const result = { profile: profile() };
      writeFileSync(join(${JSON.stringify(taken)}, String(run)), '');
      done(null, result);
    }
  };`;

const files = (dir, mention = '') =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((file) => [file, readFileSync(join(dir, file), 'utf8')])
      .filter(([, text]) => text.includes(mention)),
  );
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));

test('a later healthy scan cannot replace the evidence of the scan that lost the function', async (t) => {
  const { dir, run } = project(t);
  // Two losses in a row and then a scan that keeps the function, as in the macOS run that failed.
  const lost = [];
  for (const loss of ['collection', 'collection']) {
    const { session, error } = await run(loss);
    assert.match(error?.message ?? '', /^No measured function matches --focus lib\.mjs::unique\./);
    lost.push([session, files(dir, session)]);
    assert.ok(Object.keys(lost.at(-1)[1]).length, 'the scan that lost the function left evidence');
  }
  const healthy = await run();
  assert.equal(healthy.error, null);
  assert.equal(new Set([healthy.session, ...lost.map(([session]) => session)]).size, 3);
  for (const [session, before] of lost) {
    const after = files(dir, session);
    assert.ok(Object.keys(after).length, 'the evidence of a failed scan outlives the next scans');
    // This one holds the last scan only, whichever that was.
    delete before['session.json'];
    assert.deepEqual(after, before, 'and it is unchanged');
  }
});

test('the error, the failure record and the scan record name one session and the step that lost it', async (t) => {
  const { locate } = await import('../scripts/qa/failed-scan-stage.mjs');
  const { box, dir, engine, run } = project(t);
  const wrong = await engine.execute('scan', { argv: ['node', 'app.mjs'] });
  await assert.rejects(
    engine.execute('prepare', { session: wrong.session, mode: 'native', focus: 'lib.mjs::uniqeu' }),
    /--focus lib\.mjs::uniqeu/,
  );
  for (const [loss, reason] of [
    ['collection', 'no stack V8 sampled has the function'],
    ['conversion', 'V8 sampled the function and the probe did not report it'],
  ]) {
    const { session, error } = await run(loss);
    assert.equal(/^Profiler session: (.+)$/m.exec(error.message)?.[1], session);
    const scan = json(join(dir, 'scan-' + session + '.json'));
    const failure = json(join(dir, 'focus-failure-' + session + '.json'));
    assert.equal(scan.session, session);
    assert.equal(failure.session, session);
    assert.deepEqual(failure.focus, { file: 'lib.mjs', name: 'unique' });
    assert.equal(failure.matches, 0);
    const found = locate(failure, scan);
    assert.deepEqual([found.stage, found.reason], [loss, reason]);
    assert.equal(found.facts.target_stack > 0, loss === 'conversion');
    assert.ok(found.facts.project_direct > 0, 'the caller or the function has the samples');
    const [{ raw }] = scan.profiles;
    // Every sample V8 returned is in exactly one class, whatever the probe made of it later.
    assert.equal(
      Object.values(raw.classes).reduce((sum, c) => sum + c.direct, 0),
      raw.samples,
    );
    assert.equal(
      Object.values(raw.classes).reduce((sum, c) => sum + c.nodes, 0),
      raw.nodes,
    );
    assert.ok(raw.samples > 0);
  }
  // A mistyped name is a failure of its own. It is not the event, and its healthy scan shows the function.
  const typo = json(join(dir, 'focus-failure-' + wrong.session + '.json'));
  const scan = json(join(dir, 'scan-' + wrong.session + '.json'));
  assert.equal(locate(typo, scan).stage, null);
  assert.ok(
    scan.profiles[0].raw.rows.some((r) => r.name === 'unique' && r.script === 'lib.mjs' && r.stack > 0),
  );
  assert.ok(scan.profiles[0].converted.rows.some((r) => r.name === 'unique' && r.self_us > 0));
  assert.ok(scan.merged.rows.some((r) => r.merged?.name === 'unique' && r.known));
  assert.ok(scan.worker_hot.rows.some((r) => r.name === 'unique' && r.known));
  assert.ok(scan.hot.some((r) => r.name === 'unique' && r.known && r.self_us > 0));
  for (const text of Object.values(files(dir)))
    for (const hidden of [box, tmpdir(), process.execPath, 'file:', 'argv', 'app.mjs"]'])
      assert.ok(!text.includes(hidden), 'a record holds ' + hidden);
});

test('without the opt-in a lost function leaves no record and the ordinary message', async (t) => {
  const { dir, engine, run } = project(t, { capture: false });
  const { session, error } = await run('collection');
  assert.match(error.message, /^No measured function matches --focus lib\.mjs::unique\./);
  assert.doesNotMatch(error.message, /Profiler|session/);
  assert.throws(() => readdirSync(dir), { code: 'ENOENT' });
  assert.deepEqual(
    engine.vault.load(session).scan.notes.filter((note) => /^profile (?:evidence|diagnostic)/.test(note)),
    [],
  );
});

test('a short program profiled again keeps every profile, and a loss in all of them is collection', async (t) => {
  const { dir, taken, engine, scan } = tiny(
    t,
    Array.from({ length: 5 }, () => ['other', 'other', 'app']),
  );
  const { session, error } = await scan();
  assert.match(error?.message ?? '', /^No measured function matches --focus lib\.mjs::unique\./);
  assert.equal(readdirSync(taken).length, 5, 'it ran under the probe five times');
  const record = json(join(dir, 'scan-' + session + '.json'));
  const failure = json(join(dir, 'focus-failure-' + session + '.json'));
  assert.deepEqual(
    [record.level, record.reports, record.malformed, record.profiles_omitted],
    ['replay', 1, 0, 0],
  );
  assert.equal(record.profiles.length, 5, 'every profiling run left a profile');
  assert.equal(record.merged.reports, 5);
  assert.ok(record.profiles.every((p) => p.raw.available && p.converted.completed));
  const notes = engine.vault.load(session).scan.notes.filter((note) => note.startsWith('profile evidence '));
  assert.equal(notes.length, 7, 'five profiles, one merge and one worker list, none cut short');
  const stages = notes.map((note) => JSON.parse(note.slice('profile evidence '.length)).stage);
  assert.deepEqual([stages.filter((s) => s === 'profile').length, stages.filter((s) => s === 'merged').length], [5, 1]);
  const { locate } = await import('../scripts/qa/failed-scan-stage.mjs');
  const found = locate(failure, record);
  assert.deepEqual([found.stage, found.reason], ['collection', 'no stack V8 sampled has the function']);

  // One profile short of what the worker merged: nothing may be named.
  const short = structuredClone(record);
  short.profiles.pop();
  const mismatch = locate({ ...failure, scan: structuredClone(short) }, short);
  assert.equal(mismatch.stage, null);
  assert.match(mismatch.reason, /another number|not every process/);
});

test('a function found by the second short profile leaves a healthy scan with two profiles', async (t) => {
  const { dir, taken, scan } = tiny(t, [
    ['other', 'other', 'app'],
    [...Array(10).fill('other'), ...Array(10).fill('unique')],
  ]);
  const { session, error } = await scan();
  assert.equal(error, null, error?.message);
  assert.equal(readdirSync(taken).length, 2);
  const record = json(join(dir, 'scan-' + session + '.json'));
  assert.deepEqual(
    [record.level, record.reports, record.malformed, record.profiles.length, record.merged.reports],
    ['replay', 1, 0, 2, 2],
  );
  const saw = (i) =>
    record.profiles[i].raw.rows.some((r) => r.script === 'lib.mjs' && r.name === 'unique' && r.stack > 0);
  assert.deepEqual([saw(0), saw(1)], [false, true]);
  assert.ok(record.hot.some((r) => r.file === 'lib.mjs' && r.name === 'unique'));
  assert.equal(existsSync(join(dir, 'focus-failure-' + session + '.json')), false);
});

test('when one of several runs saw the function, a later loss is named by the later step', async () => {
  const first = notesOf('collection');
  const later = notesOf('merge');
  const found = await locateNotes({
    first: first.profile,
    later: later.profile,
    merged: { ...later.merged, reports: 2 },
    hot: later.hot,
  });
  assert.deepEqual([found.stage, found.reason], ['merge', 'the merged profile has no row for the function']);
});

test('the raw evidence counts every node and sample by hand-counted totals', (t) => {
  const { rawEvidence } = createRequire(import.meta.url)('../crates/fa-lang-node/rt/evidence.cjs');
  const box = realpathSync(mkdtempSync(join(tmpdir(), 'fa-raw-evidence-')));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const root = join(box, 'project');
  mkdirSync(root);
  for (const file of [join(root, 'lib.mjs'), join(box, 'elsewhere.mjs')]) writeFileSync(file, '');
  symlinkSync(root, join(box, 'alias'), 'junction');
  const at = (file) => pathToFileURL(join(root, file)).href;
  const node = (id, functionName, url, children = [], positionTicks) => ({
    id,
    callFrame: { functionName, url, lineNumber: 0, columnNumber: 15 },
    children,
    ...(positionTicks ? { positionTicks } : {}),
  });
  const profile = {
    nodes: [
      node(1, '(root)', '', [2, 8, 9, 10, 11]),
      node(
        2,
        '',
        at('app.mjs'),
        [3, 6],
        [
          { line: 5, ticks: 3 },
          { line: 2, ticks: 1 },
        ],
      ),
      node(3, 'unique', at('lib.mjs'), [4, 5]),
      // The function calls itself, and a built-in whose name is also a name every object has.
      node(4, 'unique', at('lib.mjs')),
      node(5, 'constructor', ''),
      node(6, 'hidden', at('node_modules/p/index.js'), [7]),
      node(7, 'elsewhere', at('../elsewhere.mjs')),
      node(8, '(program)', ''),
      node(9, 'run', 'node:internal/main'),
      // A file that is gone could have been the project's. A file under another path of the project is.
      node(10, 'gone', at('../gone.mjs')),
      node(11, 'aliased', at('../alias/lib.mjs')),
    ],
    samples: [2, 2, 2, 2, 3, 4, 4, 5, 7, 8, 9, 9, 77, 10, 11],
    timeDeltas: [100, 2000, 0, -5, 2000, 9000, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    startTime: 1000,
    endTime: 21_000,
  };
  const before = JSON.stringify(profile);
  const raw = rawEvidence(profile, [root]);
  assert.equal(JSON.stringify(profile), before);
  assert.deepEqual([raw.nodes, raw.samples, raw.unknown_samples, raw.duration_us], [11, 15, 1, 20_000]);
  assert.deepEqual(raw.deltas, { count: 15, first_us: 100, max_us: 9000, sum_us: 13_104, nonpositive: 2 });
  assert.deepEqual(raw.classes, {
    root: { nodes: 1, direct: 0 },
    program: { nodes: 1, direct: 1 },
    idle: { nodes: 0, direct: 0 },
    gc: { nodes: 0, direct: 0 },
    native: { nodes: 1, direct: 1 },
    runtime: { nodes: 1, direct: 2 },
    probe: { nodes: 0, direct: 0 },
    project: { nodes: 5, direct: 8 },
    outside: { nodes: 1, direct: 1 },
    unplaced: { nodes: 1, direct: 1 },
  });
  const row = { line: 1, column: 16 };
  assert.deepEqual(raw.rows, [
    // 4 of its own, 4 under unique and 1 under hidden.
    {
      script: 'app.mjs',
      ...row,
      name: '',
      nodes: 1,
      direct: 4,
      stack: 9,
      ticks: [
        [5, 3],
        [2, 1],
      ],
      tick_lines: 2,
    },
    // Samples 3, 4, 4 and 5: the recursion counts each of them once.
    { script: 'lib.mjs', ...row, name: 'unique', nodes: 2, direct: 3, stack: 4, ticks: [], tick_lines: 0 },
    { script: 'lib.mjs', ...row, name: 'aliased', nodes: 1, direct: 1, stack: 1, ticks: [], tick_lines: 0 },
    {
      script: 'node_modules/p/index.js',
      ...row,
      name: 'hidden',
      nodes: 1,
      direct: 0,
      stack: 1,
      ticks: [],
      tick_lines: 0,
    },
  ]);
  assert.deepEqual(raw.omitted, { rows: 0, direct: 0 });
  assert.deepEqual(rawEvidence(null, [root]), { available: false });

  const many = Array.from({ length: 20 }, (_, i) => node(i + 2, 'f' + i, at('many.mjs')));
  const wide = rawEvidence(
    {
      nodes: [
        node(
          1,
          '(root)',
          '',
          many.map((n) => n.id),
        ),
        ...many,
      ],
      samples: [2, 20, 21, 21],
      timeDeltas: [],
    },
    [root],
  );
  assert.equal(wide.rows.length, 16);
  assert.deepEqual([wide.rows[0].name, wide.rows[0].stack], ['f19', 2], 'the sampled functions come first');
  assert.deepEqual(wide.omitted, { rows: 4, direct: 0 });
});

test('a record keeps known counters and project names, and counts evidence it cannot read', async () => {
  const { scanRecord } = await import('../dist/scan-evidence.js');
  const note = (value) => 'profile evidence ' + JSON.stringify(value);
  const secret = '/Users/PRIVATE/secret';
  const profile = {
    v: 1,
    stage: 'profile',
    pid: 7,
    thread: 0,
    argv: [secret],
    raw: {
      available: true,
      nodes: 3,
      samples: secret,
      profile: { nodes: [secret] },
      classes: { project: { nodes: 2, direct: 1, url: secret }, PRIVATE: { nodes: 1, direct: 1 } },
      rows: [
        { script: secret + '.mjs', name: 'a "b"\n', stack: 1, url: secret },
        { script: '../PRIVATE.mjs', name: 'up', stack: 1 },
        { script: 'lib.mjs', name: 'unique', stack: 4, ticks: [[5, 3], secret] },
      ],
      omitted: { rows: 0, direct: 0 },
    },
    converted: {
      completed: true,
      error: secret,
      rows: [{ file: 'file://' + secret, name: 'unique', self_us: 5 }],
    },
  };
  const scan = (notes) => ({
    id: 'abc-1',
    created: '2027-01-02T00:00:00.000Z',
    root: secret,
    request: { argv: [secret] },
    scan: {
      level: 'replay',
      probes: 1,
      interval: 0.002,
      command: secret,
      notes,
      hot: Array.from({ length: 40 }, (_, i) => ({
        symbol: { file: i ? 'lib.mjs' : secret, name: 'f' + i, line: 1 },
        known: true,
        sampled: true,
        self: 0.5,
        total: 1,
        calls: null,
        env: secret,
      })),
    },
  });
  const record = scanRecord(scan([secret, note(profile)]));
  assert.ok(!/PRIVATE|secret/.test(JSON.stringify(record)), JSON.stringify(record));
  assert.equal(record.malformed, 0);
  const [{ raw, converted }] = record.profiles;
  assert.equal(raw.samples, null, 'a counter that is no number is not known, and not zero');
  assert.deepEqual(
    raw.rows.map((r) => [r.script, r.name, r.stack]),
    [
      ['(unresolved)', '(redacted)', 1],
      ['(unresolved)', 'up', 1],
      ['lib.mjs', 'unique', 4],
    ],
  );
  assert.deepEqual(raw.rows[2].ticks, [
    [5, 3],
    [null, null],
  ]);
  assert.deepEqual([converted.rows[0].file, converted.rows[0].self_us], ['(unresolved)', 5]);
  assert.deepEqual([record.hot_rows, record.hot.length], [40, 32], 'rows that are left out stay counted');

  const long = { ...profile, raw: { ...profile.raw, rows: Array(33).fill({ script: 'a.mjs' }) } };
  const broken = scanRecord(
    scan([
      'profile evidence {',
      note({ v: 2, stage: 'profile' }),
      note({ v: 1, failed: true }),
      note(long),
    ]),
  );
  assert.deepEqual([broken.malformed, broken.profiles.length], [4, 0]);
});

// The records of a scan in which every step kept the function, as the three steps describe it.
const healthy = () => {
  const unique = { file: 'lib.mjs', name: 'unique', line: 1 };
  const scan = {
    session: 's-1',
    level: 'replay',
    reports: 1,
    report_read_failed: false,
    malformed: 0,
    profiles: [
      {
        raw: {
          available: true,
          nodes: 75,
          samples: 8,
          unknown_samples: 0,
          classes: { project: { nodes: 2, direct: 8 }, unplaced: { nodes: 0, direct: 0 } },
          rows: [{ script: 'lib.mjs', name: 'unique', nodes: 1, direct: 7, stack: 8 }],
          omitted: { rows: 0, direct: 0 },
        },
        converted: { completed: true, omitted: 0, rows: [{ ...unique, self_us: 14_000 }] },
      },
    ],
    profiles_omitted: 0,
    merged: { reports: 1, omitted: 0, rows: [{ reported: unique, merged: unique, known: true }] },
    worker_hot: { omitted: 0, rows: [{ ...unique, known: true }] },
    hot_rows: 1,
    hot: [{ ...unique, known: true }],
  };
  return {
    failure: { session: 's-1', kind: 'no-match', focus: { file: 'lib.mjs', name: 'unique' }, matches: 0 },
    scan,
  };
};
/** The step found when `change` is made to a scan that kept the function. */
async function locateAfter(change) {
  const { locate } = await import('../scripts/qa/failed-scan-stage.mjs');
  const { failure, scan } = healthy();
  change(scan, failure);
  return locate({ scan: structuredClone(scan), ...failure }, scan);
}
const dropHot = (scan) => {
  scan.worker_hot.rows = [];
  scan.hot = [];
  scan.hot_rows = 0;
};
const dropRaw = (scan) => {
  scan.profiles[0].raw.rows = [];
  scan.profiles[0].converted.rows = [];
  scan.merged.rows = [];
  dropHot(scan);
};
const anotherName = { script: 'lib.mjs', name: 'unique2', nodes: 1, direct: 7, stack: 8 };

test('each step is named from the first place the function is missing', async () => {
  for (const [stage, reason, change] of [
    ['collection', /^no stack/, dropRaw],
    [
      'collection',
      /without samples/,
      (scan) => {
        dropRaw(scan);
        scan.profiles[0].raw.samples = 0;
      },
    ],
    [
      'collection',
      /charged no sample/,
      (scan) => {
        dropRaw(scan);
        scan.profiles[0].raw.rows = [{ script: 'lib.mjs', name: 'unique', nodes: 1, direct: 0, stack: 0 }];
      },
    ],
    ['collection', /returned no profile/, (scan) => void (scan.profiles[0].raw = { available: false })],
    [
      'conversion',
      /did not report it/,
      (scan) => {
        const { rows } = scan.profiles[0].raw;
        dropRaw(scan);
        scan.profiles[0].raw.rows = rows;
      },
    ],
    ['conversion', /stopped while/, (scan) => void (scan.profiles[0].converted.completed = false)],
    [
      'merge',
      /did not receive/,
      (scan) => {
        scan.merged.rows = [];
        dropHot(scan);
      },
    ],
    [
      'merge',
      /no row/,
      (scan) => {
        scan.merged.rows[0].merged = null;
        dropHot(scan);
      },
    ],
    [
      'name-mapping',
      /another symbol/,
      (scan) => {
        scan.merged.rows[0].merged = { file: 'lib.mjs', name: 'other', line: 1 };
        scan.hot[0].name = 'other';
      },
    ],
    ['selection', /worker left the merged/, dropHot],
    [
      'selection',
      /engine dropped/,
      (scan) => {
        scan.hot = [];
        scan.hot_rows = 0;
      },
    ],
    ['selection', /comparison did not find/, () => {}],
  ]) {
    const found = await locateAfter(change);
    assert.equal(found.stage, stage, reason + ' gave ' + JSON.stringify(found));
    assert.match(found.reason, reason);
  }
});

test('missing, cut short, contradictory or unrelated evidence names no step', async () => {
  const { locate } = await import('../scripts/qa/failed-scan-stage.mjs');
  const { failure, scan } = healthy();
  assert.equal(locate(undefined, scan).stage, null);
  assert.equal(locate({ ...failure, scan }, undefined).stage, null);
  for (const [reason, change] of [
    [/different sessions/, (scan, failure) => void (failure.session = 's-2')],
    [/another failure/, (scan, failure) => void (failure.focus.name = 'uniqeu')],
    [/another failure/, (scan, failure) => void (failure.kind = 'other')],
    [/another scan/, (scan, failure) => void (failure.scan = { ...structuredClone(scan), hot_rows: 2 })],
    [/no function profile/, (scan) => void (scan.level = 'workload')],
    [/could not be read/, (scan) => void (scan.report_read_failed = true)],
    [/unreadable or cut/, (scan) => void (scan.malformed = 1)],
    [/no process/, (scan) => void (scan.profiles = [])],
    [/not every process/, (scan) => void (scan.reports = 2)],
    [
      /one of several/,
      (scan) => {
        scan.profiles.push({ ...scan.profiles[0], raw: { available: false } });
        scan.reports = 2;
      },
    ],
    [/sampled functions is cut/, (scan) => (dropRaw(scan), (scan.profiles[0].raw.omitted.rows = 1))],
    [/has no raw\.omitted\.rows/, (scan) => (dropRaw(scan), (scan.profiles[0].raw.omitted.rows = null))],
    [/nodes the profile/, (scan) => (dropRaw(scan), (scan.profiles[0].raw.unknown_samples = 1))],
    [/place is not known/, (scan) => (dropRaw(scan), (scan.profiles[0].raw.classes.unplaced.nodes = 1))],
    [/from V8 and present later/, (scan) => void (scan.profiles[0].raw.rows = [])],
    [/with another name/, (scan) => (dropRaw(scan), scan.profiles[0].raw.rows.push(anotherName))],
    [/left no evidence of its merge/, (scan) => void (scan.merged = null)],
    [/another number/, (scan) => void (scan.merged.reports = 2)],
    [/no evidence of its list/, (scan) => void (scan.worker_hot = null)],
    [/worker's list is cut/, (scan) => void (scan.worker_hot = { omitted: 1, rows: [] })],
    [/worker's list and present/, (scan) => void (scan.worker_hot.rows = [])],
    [/measured functions is cut/, (scan) => void (scan.hot = [])],
    [/not missing/, (scan, failure) => void (failure.matches = 1)],
  ]) {
    const found = await locateAfter(change);
    assert.equal(found.stage, null, reason + ' gave ' + JSON.stringify(found));
    assert.match(found.reason, reason);
  }
});

// What the probe and the worker write for a scan that lost the function at each step. Every list has a row
// of the module too, so that the fields of a row can be taken away when the function itself is not listed.
function notesOf(stage) {
  const at = (file, name) => ({ file, name, line: 1 });
  const unique = at('lib.mjs', 'unique');
  const main = at('app.mjs', '(module)');
  const steps = ['collection', 'conversion', 'merge', 'name-mapping', 'selection'];
  const reached = (step) => steps.indexOf(stage) > steps.indexOf(step);
  const classes = 'root program idle gc native runtime probe project outside unplaced'.split(' ');
  const row = (script, name) => ({
    script,
    line: 1,
    column: 1,
    name,
    nodes: 1,
    direct: 4,
    stack: 4,
    ticks: [],
    tick_lines: 0,
  });
  return {
    profile: {
      v: 1,
      stage: 'profile',
      pid: 7,
      thread: 0,
      raw: {
        available: true,
        nodes: 12,
        samples: 8,
        unknown_samples: 0,
        classes: Object.fromEntries(
          classes.map((kind) => [
            kind,
            { nodes: kind === 'unplaced' ? 0 : 1, direct: kind === 'project' ? 8 : 0 },
          ]),
        ),
        rows: [row('app.mjs', ''), ...(reached('collection') ? [row('lib.mjs', 'unique')] : [])],
        omitted: { rows: 0, direct: 0 },
      },
      converted: {
        completed: true,
        functions: 2,
        project: 2,
        spacing_us: 0,
        rows: [main, ...(reached('conversion') ? [unique] : [])].map((s) => ({
          ...s,
          self_us: 1,
          total_us: 1,
        })),
        omitted: 0,
      },
    },
    merged: {
      v: 1,
      stage: 'merged',
      reports: 1,
      functions: 2,
      project: 2,
      omitted: 0,
      rows: [
        { reported: main, merged: main, known: false },
        ...(stage === 'merge' ? [{ reported: unique, merged: null, known: true }] : []),
        ...(stage === 'name-mapping'
          ? [{ reported: unique, merged: at('lib.mjs', 'other'), known: true }]
          : []),
        ...(stage === 'selection' ? [{ reported: unique, merged: unique, known: true }] : []),
      ],
    },
    hot: { v: 1, stage: 'hot', rows: [{ symbol: main, known: false }], omitted: 0 },
  };
}
/** The step found for these notes, written and read as they are in a real capture. */
async function locateNotes(notes, { probes = 1, matches = 0 } = {}) {
  const { scanRecord } = await import('../dist/scan-evidence.js');
  const { locate } = await import('../scripts/qa/failed-scan-stage.mjs');
  const texts = Object.values(notes).map((value) => 'profile evidence ' + JSON.stringify(value));
  const scan = { level: 'replay', probes, interval: 0, notes: texts, hot: [] };
  const record = JSON.parse(JSON.stringify(scanRecord({ id: 's-1', created: '', scan })));
  const at = { file: 'lib.mjs', name: 'unique' };
  return locate({ session: 's-1', kind: 'no-match', focus: at, matches, scan: record }, record);
}

// Written from what the answer rests on, not read from the code that checks it.
const needed = {
  profile: [
    'raw',
    'raw.available',
    'raw.nodes',
    'raw.samples',
    'raw.unknown_samples',
    'raw.classes',
    ...'root program idle gc native runtime probe project outside unplaced'
      .split(' ')
      .flatMap((kind) => ['', '.nodes', '.direct'].map((field) => 'raw.classes.' + kind + field)),
    'raw.omitted',
    'raw.omitted.rows',
    'raw.rows',
    ...['script', 'name', 'nodes', 'direct', 'stack'].map((field) => 'raw.rows.0.' + field),
    'converted',
    'converted.completed',
    'converted.omitted',
    'converted.rows',
    'converted.rows.0.file',
    'converted.rows.0.name',
  ],
  merged: [
    'reports',
    'omitted',
    'rows',
    'rows.0.reported',
    'rows.0.reported.file',
    'rows.0.reported.name',
    'rows.0.merged',
    'rows.0.merged.file',
    'rows.0.merged.name',
  ],
  hot: ['omitted', 'rows', 'rows.0.symbol', 'rows.0.symbol.file', 'rows.0.symbol.name'],
};

test('evidence without any one thing the answer rests on names no step', async () => {
  const wrong = [];
  const expectNone = async (what, notes, scan) => {
    const found = await locateNotes(notes, scan).catch((error) => ({ stage: 'threw ' + error.name }));
    if (found.stage !== null) wrong.push(what + ' gave ' + found.stage);
  };
  for (const stage of ['collection', 'conversion', 'merge', 'name-mapping', 'selection']) {
    const whole = await locateNotes(notesOf(stage));
    assert.equal(whole.stage, stage, 'with everything there: ' + JSON.stringify(whole));
    for (const [note, paths] of Object.entries(needed)) {
      const { [note]: _, ...others } = notesOf(stage);
      await expectNone(`${stage} without the ${note} note`, others);
      for (const path of paths) {
        const notes = notesOf(stage);
        const keys = path.split('.');
        const last = keys.pop();
        const holder = keys.reduce((value, key) => value[key], notes[note]);
        assert.ok(last in holder, path + ' is in the whole evidence');
        delete holder[last];
        await expectNone(`${stage} without ${note} ${path}`, notes);
      }
    }
    await expectNone(stage + ' without the number of reports', notesOf(stage), { probes: null });
    await expectNone(stage + ' without the number of matches', notesOf(stage), { matches: null });
  }
  assert.deepEqual(wrong, []);
});

test('a name V8 makes up from a path is replaced in the record of a real scan', async (t) => {
  // Legal JavaScript: V8 names the function after the property it is stored in.
  const { dir, engine, run } = project(t, {
    lib: `export const holders = {};
holders['/Users/PRIVATE/secret'] = function (n) {
  let x = 0;
  for (let i = 0; i < n; i++) x = (x + i * 5) % 1000003;
  return x;
};
`,
    app: `import { holders } from './lib.mjs';
for (let i = 0; i < 6; i++) n += holders['/Users/PRIVATE/secret'](10_000_000);
console.log(n);
`,
  });
  const { session, error } = await run();
  assert.equal(error, null);
  const notes = engine.vault.load(session).scan.notes.join('\n');
  assert.match(notes, /holders\.\/Users\/PRIVATE\/secret/, 'V8 did make that name up');
  const text = readFileSync(join(dir, 'scan-' + session + '.json'), 'utf8');
  assert.doesNotMatch(text, /PRIVATE|Users|secret/);
  const { raw, converted } = JSON.parse(text).profiles[0];
  // A sample can also land in the code of the module, which V8 and the probe name like this.
  const moduleCode = ['', '(module)'];
  for (const rows of [
    raw.rows.filter((r) => r.script === 'lib.mjs'),
    converted.rows.filter((r) => r.file === 'lib.mjs'),
  ])
    assert.deepEqual(
      rows
        .map((r) => r.name)
        .filter((name) => !moduleCode.includes(name))
        .sort(),
      ['(redacted)', 'unique'],
    );
});

test('ordinary names stay apart and any other is replaced, in every list of the record', async () => {
  const { scanRecord } = await import('../dist/scan-evidence.js');
  const ordinary = [
    ...['', 'unique', '(module)', '(anonymous)', 'Shop.run', '#run', 'Shop.#run', 'get total', 'set total'],
    ...[
      '$_1',
      'größe',
      'Shop.<computed>',
      '<instance_members_initializer>',
      '[Symbol.iterator]',
      'unique[]',
    ],
  ];
  const others = [
    ...[
      'holders./Users/PRIVATE/secret',
      '/Users/PRIVATE',
      'a./PRIVATE',
      'C:\\Users\\PRIVATE',
      'file:PRIVATE',
    ],
    ...[
      '%2FPRIVATE',
      'a\u2215PRIVATE',
      '~PRIVATE',
      'PRIVATE x',
      'x PRIVATE',
      'get PRIVATE/x',
      'PRIVATE\n',
      '.PRIVATE',
    ],
  ];
  const names = (name) => {
    const notes = notesOf('selection');
    notes.profile.raw.rows[1].name = name;
    for (const row of [notes.profile.converted.rows[1], notes.merged.rows[1].reported]) row.name = name;
    notes.merged.rows[1] = { reported: { file: 'lib.mjs', name }, merged: { file: 'lib.mjs', name } };
    notes.hot.rows[0].symbol = { file: 'lib.mjs', name };
    const hot = [{ symbol: { file: 'lib.mjs', name, line: 1 }, self: 0, total: 0 }];
    const texts = Object.values(notes).map((value) => 'profile evidence ' + JSON.stringify(value));
    const scan = { level: 'replay', probes: 1, interval: 0, notes: texts, hot };
    const record = scanRecord({ id: 's-1', created: '', scan });
    assert.doesNotMatch(JSON.stringify(record), /PRIVATE/);
    const [{ raw, converted }] = record.profiles;
    const { reported, merged } = record.merged.rows[1];
    return [raw.rows[1], converted.rows[1], reported, merged, record.worker_hot.rows[0], record.hot[0]].map(
      (r) => r.name,
    );
  };
  for (const name of ordinary) assert.deepEqual(names(name), Array(6).fill(name));
  for (const name of others) assert.deepEqual(names(name), Array(6).fill('(redacted)'), name);

  // A replaced name in the file of the function is still another name there.
  const notes = notesOf('collection');
  notes.profile.raw.rows.push({ ...notes.profile.raw.rows[0], script: 'lib.mjs', name: others[0] });
  const found = await locateNotes(notes);
  assert.equal(found.stage, null);
  assert.match(found.reason, /with another name/);
});

// A repetition as the runner sees it: the files of seven tests, of which `at` have failed.
function repetition(
  t,
  { fail, at = fail ? [4] : [], tests = 7, scans = 7, status = fail ? 1 : 0, record = true } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'fa-failed-scan-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { failure, scan } = healthy();
  dropRaw(scan);
  const lost = (i) => fail === 'focus' && at.includes(i);
  const line = (i) => ({
    test: 'test ' + i,
    status: at.includes(i) ? 'fail' : 'pass',
    skipped: false,
    failure: at.includes(i) ? 'testCodeFailure' : null,
    missing_focus: lost(i),
    session: lost(i) ? 's-' + i : null,
  });
  const lines = Array.from({ length: tests }, (_, i) => JSON.stringify(line(i)) + '\n');
  writeFileSync(join(dir, 'tests.jsonl'), lines.join(''));
  for (let i = 0; i < scans; i++) {
    const session = 's-' + i;
    writeFileSync(join(dir, `scan-${session}.json`), JSON.stringify({ ...scan, session }));
    if (lost(i) && record)
      writeFileSync(
        join(dir, `focus-failure-${session}.json`),
        JSON.stringify({ ...failure, session, scan: { ...scan, session } }),
      );
  }
  return [dir, { status, signal: null, ms: 5 }];
}

test('a repetition joins the failed test to its own scan, and nothing else counts as the event', async (t) => {
  const { observe } = await import('../scripts/qa/failed-scan-series.mjs');
  const lost = observe(...repetition(t, { fail: 'focus' }));
  assert.deepEqual(lost.problems, []);
  assert.deepEqual(
    lost.lost.map((x) => [x.test, x.session, x.stage]),
    [['test 4', 's-4', 'collection']],
  );
  assert.deepEqual([lost.exit, lost.tests], [1, { ran: 7, pass: 6, fail: 1 }]);

  // Two tests in a row lose it and the last one does not: each keeps its own session.
  const twice = observe(...repetition(t, { fail: 'focus', at: [4, 5] }));
  assert.deepEqual(twice.problems, []);
  assert.deepEqual(
    twice.lost.map((x) => [x.test, x.session, x.stage]),
    [
      ['test 4', 's-4', 'collection'],
      ['test 5', 's-5', 'collection'],
    ],
  );

  const unlinked = observe(...repetition(t, { fail: 'focus', record: false }));
  assert.equal(unlinked.lost[0].stage, null, 'an observed loss without its record names no step');

  const other = observe(...repetition(t, { fail: 'timing' }));
  assert.deepEqual([other.lost, other.problems], [[], []]);
  assert.deepEqual(other.other_failures, [{ test: 'test 4', failure: 'testCodeFailure' }]);
  // That test can have ended before its scan did. A passed test cannot.
  assert.deepEqual(observe(...repetition(t, { fail: 'timing', scans: 6 })).problems, []);

  for (const [what, options] of [
    ['no test ran', { tests: 0, scans: 0 }],
    ['a test is missing', { tests: 6 }],
    ['a scan record is missing', { scans: 6 }],
    ['the run failed and no test did', { status: 1 }],
    ['the run was ended by a signal', { status: null }],
  ])
    assert.notDeepEqual(observe(...repetition(t, options)).problems, [], what);

  const [dir, end] = repetition(t);
  writeFileSync(join(dir, 'focus-failure-s-9.json'), JSON.stringify({ session: 's-9' }));
  const stray = observe(dir, end);
  assert.deepEqual([stray.lost, stray.unclaimed], [[], ['s-9']]);
  assert.match(stray.problems.join(), /belongs to no failed test/);
  rmSync(join(dir, 'tests.jsonl'));
  assert.match(observe(dir, end).problems.join(), /test results cannot be read/);
});

test('a repetition reports how many scans had a function profile and how many had more than one', async (t) => {
  const { observe } = await import('../scripts/qa/failed-scan-series.mjs');
  const [dir, end] = repetition(t);
  const plain = json(join(dir, 'scan-s-0.json'));
  writeFileSync(join(dir, 'scan-s-0.json'), JSON.stringify({ ...plain, level: 'workload', profiles: [] }));
  for (const [session, count] of [
    ['s-1', 2],
    ['s-2', 5],
  ]) {
    const one = json(join(dir, 'scan-' + session + '.json'));
    const profiles = Array.from({ length: count }, (_, pid) => ({ ...one.profiles[0], pid }));
    writeFileSync(
      join(dir, 'scan-' + session + '.json'),
      JSON.stringify({ ...one, profiles, merged: { ...one.merged, reports: count } }),
    );
  }
  const result = observe(dir, end);
  assert.deepEqual(result.problems, []);
  assert.deepEqual([result.profiled_scans, result.multi_profile_scans], [6, 2]);
});

test('the series ends at the first loss or a fixed limit, and no failure becomes a success', async () => {
  const { series, REPETITIONS, LAST_START_MS } = await import('../scripts/qa/failed-scan-series.mjs');
  const pass = { exit: 0, lost: [], other_failures: [], problems: [] };
  const timing = { ...pass, exit: 1, other_failures: [{ test: 'a', failure: 'testCodeFailure' }] };
  const lost = { ...pass, exit: 1, lost: [{ test: 'b', stage: 'collection' }] };
  const play = (results, clock = () => 0) => {
    const saved = [];
    const done = series(
      (n) => results[n - 1] ?? pass,
      (state) => saved.push(JSON.stringify(state)),
      clock,
    );
    assert.equal(saved.at(-1), JSON.stringify(done), 'the last state is saved');
    return [done.stopped, done.repetitions.length, done.observed, done.exit];
  };
  assert.deepEqual([REPETITIONS, LAST_START_MS], [30, 1_320_000]);
  assert.deepEqual(play([]), ['repetitions', 30, false, 0]);
  assert.deepEqual(play([pass, pass, lost]), ['lost', 3, true, 1]);
  assert.deepEqual(
    play([timing]),
    ['repetitions', 30, false, 1],
    'another failure is kept and ends nothing',
  );
  assert.deepEqual(play([timing, lost]), ['lost', 2, true, 1]);
  assert.deepEqual(play([{ ...pass, problems: ['x'] }]), ['evidence', 1, false, 1]);
  let now = -300_000;
  assert.deepEqual(
    play([], () => (now += 300_000)),
    ['time', 4, false, 0],
  );
  assert.deepEqual(
    play(
      [],
      (
        (n) => () =>
          n++ * LAST_START_MS
      )(0),
    ),
    ['time', 0, false, 1],
    'nothing ran',
  );
});

test('the reporter keeps the outcome and the session of a real test run, without text or paths', (t) => {
  const box = mkdtempSync(join(tmpdir(), 'fa-failed-scan-report-'));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const run = (file, text) => {
    writeFileSync(join(box, file), text);
    const env = { ...process.env, NO_COLOR: '1' };
    delete env.NODE_TEST_CONTEXT;
    const reporter = pathToFileURL(resolve('scripts/qa/failed-scan-reporter.mjs')).href;
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=' + reporter, join(box, file)], {
      encoding: 'utf8',
      env,
    });
    assert.ok(!/PRIVATE/.test(result.stdout) && !result.stdout.includes(box), result.stdout);
    const lines = result.stdout.split('\n').filter(Boolean);
    return { status: result.status, lines: lines.map((x) => JSON.parse(x)).map(({ ms, ...x }) => x) };
  };
  const focusError =
    'No measured function matches --focus lib.mjs::unique. PRIVATE\\n\\nProfiler diagnostics:\\nx\\nProfiler session: abc-1';
  const found = run(
    'mixed.test.mjs',
    `import { test } from 'node:test';
    test('kept', () => {});
    test('lost', async () => { const e = new Error('x'); e.message = '${focusError}'; throw e; });
    test('other', () => { throw new Error('PRIVATE --focus lib.mjs::unique'); });`,
  );
  assert.equal(found.status, 1);
  const line = { status: 'fail', skipped: false, failure: 'testCodeFailure' };
  assert.deepEqual(found.lines, [
    { test: 'kept', status: 'pass', skipped: false, failure: null, missing_focus: false, session: null },
    { test: 'lost', ...line, missing_focus: true, session: 'abc-1' },
    { test: 'other', ...line, missing_focus: false, session: null },
  ]);
  const unloaded = run('unloaded.test.mjs', "import './PRIVATE-missing.mjs';");
  assert.equal(unloaded.status, 1);
  assert.deepEqual(
    unloaded.lines.map((x) => [x.test, x.status, x.missing_focus]),
    [['(unlisted)', 'fail', false]],
  );
});

test('the runner refuses inherited probe settings without printing them', () => {
  const check = (extra) =>
    spawnSync(process.execPath, ['scripts/qa/failed-scan-series.mjs', '--check-environment'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...extra,
      },
    });
  const clean = check({});
  assert.equal(clean.status, 0, clean.stderr);
  for (const name of [
    'FAST_ANYTHING_HOME',
    'FA_PROFILE_DIAGNOSTICS',
    'FAST_PROBE_PROFILE_DIAGNOSTICS',
    'FAST_PROBE_SPEC',
  ]) {
    const refused = check({ [name]: 'PRIVATE' });
    assert.equal(refused.status, 1, name);
    assert.match(refused.stderr, new RegExp('Unset ' + name));
    assert.doesNotMatch(refused.stderr + refused.stdout, /PRIVATE/);
  }
});

// The shape of the files only. Nothing here says that the job ran.
test('the capture workflow runs one bounded job on one branch, which the ordinary matrix leaves out', () => {
  const read = (name) =>
    parse(readFileSync(new URL('../.github/workflows/' + name, import.meta.url), 'utf8'));
  const branch = 'diagnostics/macos-short-profile-check';
  const workflow = read('macos-failed-scan-capture.yml');
  assert.deepEqual(workflow.on, { push: { branches: [branch] } });
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflow.jobs), ['capture']);
  const { capture } = workflow.jobs;
  assert.equal(capture['runs-on'], 'macos-26-intel');
  assert.equal(capture.strategy, undefined);
  assert.equal(capture.if, 'github.run_attempt == 1');
  assert.equal(capture['timeout-minutes'], 50);
  for (const step of capture.steps) {
    if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
    assert.equal(step['continue-on-error'], undefined);
  }
  const runs = capture.steps.map((step) => step.run);
  assert.equal(runs.filter((run) => run === 'node scripts/qa/failed-scan-series.mjs').length, 1);
  assert.ok(runs.indexOf('npm run build') < runs.indexOf('node scripts/qa/failed-scan-series.mjs'));
  const upload = capture.steps.at(-1);
  assert.match(upload.uses, /^actions\/upload-artifact@/);
  assert.equal(upload.if, 'always()');
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.deepEqual(upload.with.path.trim().split('\n'), [
    'diagnostic/failed-scan/series.json',
    'diagnostic/failed-scan/run-*/tests.jsonl',
    'diagnostic/failed-scan/run-*/scan-*.json',
    'diagnostic/failed-scan/run-*/focus-failure-*.json',
  ]);
  assert.deepEqual(read('ci.yml').on.push.branches, ['**', '!' + branch]);
});
