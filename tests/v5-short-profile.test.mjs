import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Engine } from '../dist/engine.js';

// A program that ends after a few samples. The engine, the worker, the probe and the program are real.
// Only the answer of V8's sampler is written here, one for each profiling run, because how often it
// wakes up in a run this short is up to the machine: on a macOS runner it took 5 to 25 samples, and once
// 6 of them without the function that does the work.
const files = {
  'lib.mjs': `export function unique(list) {
  const out = [];
  for (const x of list) if (!out.includes(x)) out.push(x);
  return out;
}
`,
  'app.mjs': `import { unique } from './lib.mjs';
let n = 0;
for (let i = 0; i < 61; i++) n += unique([1, 2, 1]).length;
console.log(n);
`,
};
const focus = 'lib.mjs::unique';
const times = (n, where) => Array(n).fill(where);

/** Scans the program with these samples, a list for each profiling run, and plans an edit of `unique`. */
async function scan(t, samples, { changes = false, faults = [] } = {}) {
  const box = mkdtempSync(join(tmpdir(), 'fa-short-profile-'));
  const names = ['FAST_ANYTHING_HOME', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT'];
  const old = names.map((name) => [name, process.env[name]]);
  t.after(() => {
    for (const [name, value] of old) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(box, { recursive: true, force: true });
  });
  const root = join(box, 'project');
  const taken = join(box, 'taken');
  for (const dir of [root, taken]) mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  writeFileSync(join(box, 'sampler.cjs'), sampler(taken, samples, changes, faults));
  process.env.FAST_ANYTHING_HOME = join(box, 'home');
  process.env.NODE_OPTIONS = '--require=' + JSON.stringify(join(box, 'sampler.cjs').replaceAll('\\', '/'));
  delete process.env.NODE_TEST_CONTEXT;
  const engine = new Engine(root);
  const { session } = await engine.execute('scan', { argv: ['node', 'app.mjs'] });
  const planned = await engine.execute('prepare', { session, mode: 'native', focus }).then(
    (view) => ({ focus: view.attempt.plan?.focus ?? view.attempt.focus }),
    (error) => ({ error }),
  );
  const result = engine.vault.load(session).scan;
  return {
    ...planned,
    scan: result,
    notes: result.notes,
    runs: readdirSync(taken).length,
    row: (file, name) => result.hot.find((h) => h.symbol.file === file && h.symbol.name === name),
    averaged: result.notes.filter((note) => /profiling runs/.test(note)),
  };
}

// Every sample stands for 2 ms. A function without samples is not in the profile at all, as with V8.
const sampler = (taken, samples, changes, faults) => `
  const { readdirSync, readFileSync, writeFileSync } = require('node:fs');
  const { dirname, join } = require('node:path');
  const { pathToFileURL } = require('node:url');
  const run = readdirSync(${JSON.stringify(taken)}).length;
  const spec = process.env.FAST_PROBE_SPEC ? JSON.parse(readFileSync(process.env.FAST_PROBE_SPEC, 'utf8')) : null;
  if (${changes} && run > 0 && spec?.mode === 'profile') console.log('another path');
  for (const { run: at, problem } of ${JSON.stringify(faults)}) {
    if (at !== run || spec?.mode !== 'profile') continue;
    if (problem === 'report') writeFileSync(join(spec.out_dir, 'probe-999999.json'), '{broken');
    if (problem === 'file') writeFileSync('left-behind.txt', 'x');
  }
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
const near = (actual, expected, what) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
const probeProblem = (note) => note.startsWith('the probe report probe-999999.json could not be read: ');
const leftoverProblem = (note) =>
  /^the workload left 1 file\(s\) that git does not track and `outputs` does not list \(left-behind\.txt\)/.test(note);

test('a function that the first short profile missed is found by profiling again', async (t) => {
  const {
    error,
    scan: found,
    runs,
    row,
    averaged,
  } = await scan(t, [
    [...times(5, 'other'), 'app'],
    [...times(2, 'other'), 'app', ...times(7, 'unique')],
    ['other', ...times(9, 'unique')],
  ]);
  assert.equal(error, undefined, error?.message);
  // 6 and 10 samples are too few, 26 are enough.
  assert.equal(runs, 3);
  // The mean of the three runs, by hand: (0 + 7 + 9), (1 + 1 + 0) and (1 + 8 + 9) samples of 2 ms.
  near(row('lib.mjs', 'unique').self, 0.032 / 3, 'its own time');
  near(row('app.mjs', '(module)').self, 0.004 / 3, 'the own time of the caller');
  near(row('app.mjs', '(module)').total, 0.012, 'the whole time of the caller');
  assert.equal(row('lib.mjs', 'unique').calls, 61, 'the calls of one run');
  assert.equal(found.probes, 1, 'one process, however often it ran');
  assert.deepEqual(averaged, [
    'The program ends after few samples, so 3 profiling runs were averaged, with 26 samples in all.',
  ]);
});

test('a profile with enough samples is taken once and left as it is', async (t) => {
  const { error, runs, row, averaged } = await scan(t, [
    [...times(12, 'other'), ...times(8, 'unique')],
    times(20, 'other'),
  ]);
  assert.equal(error, undefined, error?.message);
  assert.equal(runs, 1);
  near(row('lib.mjs', 'unique').self, 0.016, 'its own time');
  assert.deepEqual(averaged, []);
});

test('at the limit the error stays, and a function without samples is not listed', async (t) => {
  const { error, runs, row, averaged } = await scan(t, [['other', 'other', 'app']]);
  assert.match(
    error?.message ?? '',
    /^No measured function matches --focus lib\.mjs::unique\. Write it as path::function\. This scan measured no function that can be edited\./,
  );
  assert.equal(runs, 5);
  assert.equal(row('lib.mjs', 'unique'), undefined);
  near(row('app.mjs', '(module)').self, 0.002, 'the mean of five equal runs is one of them');
  assert.deepEqual(averaged, [
    'The program ends after few samples, so 5 profiling runs were averaged, with 15 samples in all. That is too few to see every function. Give the command more work.',
  ]);
});

test('a run that prints something else is not mixed in', async (t) => {
  const {
    error,
    scan: found,
    runs,
    row,
    averaged,
  } = await scan(t, [['app'], times(20, 'unique')], {
    changes: true,
  });
  assert.match(error?.message ?? '', /^No measured function matches --focus lib\.mjs::unique\./);
  assert.equal(runs, 2, 'the one that differs is the last');
  assert.equal(row('lib.mjs', 'unique'), undefined);
  near(row('app.mjs', '(module)').self, 0.002, 'the first run alone');
  assert.equal(found.stdoutChecks.profile, true, 'the profile that is kept did print the same');
  assert.deepEqual(averaged, []);
});

test('a broken probe report only in the second profiling run is noted, and the mean is still noted after it', async (t) => {
  const { error, runs, notes, averaged } = await scan(
    t,
    [[...times(5, 'other'), 'app'], ['other', ...times(19, 'unique')]],
    { faults: [{ run: 1, problem: 'report' }] },
  );
  assert.equal(error, undefined, error?.message);
  assert.equal(runs, 2);
  const probes = notes.filter(probeProblem);
  assert.equal(probes.length, 1, 'the problem of the second run is noted once');
  assert.deepEqual(notes.filter(leftoverProblem), []);
  assert.deepEqual(
    notes.filter((note) => probeProblem(note) || /profiling runs/.test(note)),
    [probes[0], 'The program ends after few samples, so 2 profiling runs were averaged, with 26 samples in all.'],
  );
  assert.deepEqual(averaged, [
    'The program ends after few samples, so 2 profiling runs were averaged, with 26 samples in all.',
  ]);
});

test('problems of repeated profiling runs are noted once, after the first run and before the mean', async (t) => {
  const { error, runs, notes, averaged } = await scan(
    t,
    [[...times(5, 'other'), 'app'], ['other', ...times(19, 'unique')]],
    {
      faults: [
        { run: 0, problem: 'report' },
        { run: 1, problem: 'report' },
        { run: 1, problem: 'file' },
      ],
    },
  );
  assert.equal(error, undefined, error?.message);
  assert.equal(runs, 2);
  const probes = notes.filter(probeProblem);
  const leftovers = notes.filter(leftoverProblem);
  assert.equal(probes.length, 1, 'the same problem in both runs is noted once');
  assert.equal(leftovers.length, 1, 'the problem of the second run is noted');
  assert.deepEqual(
    notes.filter((note) => probeProblem(note) || leftoverProblem(note) || /profiling runs/.test(note)),
    [
      probes[0],
      leftovers[0],
      'The program ends after few samples, so 2 profiling runs were averaged, with 26 samples in all.',
    ],
  );
  assert.deepEqual(averaged, [
    'The program ends after few samples, so 2 profiling runs were averaged, with 26 samples in all.',
  ]);
});

test('a problem of a repeated run that is left out is not noted', async (t) => {
  const { error, runs, notes, averaged } = await scan(t, [['app'], times(20, 'unique')], {
    changes: true,
    faults: [{ run: 1, problem: 'report' }],
  });
  assert.match(error?.message ?? '', /^No measured function matches --focus lib\.mjs::unique\./);
  assert.equal(runs, 2, 'the differing run is the last');
  assert.deepEqual(averaged, []);
  assert.deepEqual(notes.filter(probeProblem), []);
  assert.deepEqual(notes.filter(leftoverProblem), []);
});
