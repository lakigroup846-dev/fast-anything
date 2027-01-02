import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from './model.js';
import { symbolId } from './meta.js';
import { sourceIdentity } from './session-storage.js';

// Opt-in capture of one scan, and of the focus failure that used it. Loaded only when a diagnostics
// folder is named. Every file carries its session id and is written once: a later healthy scan gets a
// file of its own and can never replace the evidence of an earlier one.
//
// The probe and the worker send their evidence as notes of the scan. Nothing of a note is copied as it
// is: known counters are read one by one as numbers, files go through the same path redaction as the
// diagnostic session, and a name is kept only when it reads like the name of a function. An unknown
// field, an argument, an error text or a path outside the project has no place to appear in.
//
// What a note does not have is null here, a counter and a list alike, and never zero or empty.
const prefix = 'profile evidence ';
const MAX_PROFILES = 8;
const MAX_ROWS = 32;
const MAX_RECORDS = 32;

type Fields = Record<string, unknown>;
const fields = (x: unknown): Fields =>
  x && typeof x === 'object' && !Array.isArray(x) ? (x as Fields) : {};
const rows = <T>(x: unknown, each: (row: Fields) => T) =>
  Array.isArray(x) ? x.slice(0, MAX_ROWS).map((row) => each(fields(row))) : null;
// The probe and the worker cut their lists themselves, and count what they left out.
const tooLong = (...lists: unknown[]) => lists.some((x) => Array.isArray(x) && x.length > MAX_ROWS);
const number = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const flag = (x: unknown) => (typeof x === 'boolean' ? x : null);
const label = (x: string) => x.replaceAll(/[\x00-\x20"\\]/g, '_').slice(0, 200);
const file = (x: unknown) => (typeof x === 'string' ? sourceIdentity(x) : null);
// V8 names a function after the place it is stored in, and a property can be named anything, a path too.
// Kept are `run`, `Shop.run`, `get total`, `#run`, `Shop.<computed>`, `[Symbol.iterator]` and `(module)`.
const part = String.raw`(?:#?[\p{ID_Start}$_][\p{ID_Continue}$]*|<[a-z_]+>|\[Symbol\.[A-Za-z]+\])`;
const ordinary = new RegExp(
  String.raw`^(?:|\((?:module|anonymous)\)|(?:(?:get|set|static|async) )*${part}(?:\.${part})*(?:\[\])?)$`,
  'u',
);
const name = (x: unknown) =>
  typeof x !== 'string' ? null : ordinary.test(x) ? x.slice(0, 200) : '(redacted)';
const numbers = (x: unknown, keys: string[]) => {
  const from = fields(x);
  return Object.fromEntries(keys.map((key) => [key, number(from[key])]));
};
const us = (seconds: number) => Math.round(seconds * 1e6);

const classes = [
  'root',
  'program',
  'idle',
  'gc',
  'native',
  'runtime',
  'probe',
  'project',
  'outside',
  'unplaced',
];

function rawProfile(x: unknown) {
  const raw = fields(x);
  if (raw.available !== true) return { available: flag(raw.available) };
  const by = fields(raw.classes);
  return {
    available: true,
    ...numbers(raw, ['nodes', 'samples', 'unknown_samples', 'duration_us']),
    deltas: numbers(raw.deltas, ['count', 'first_us', 'max_us', 'sum_us', 'nonpositive']),
    classes: Object.fromEntries(classes.map((kind) => [kind, numbers(by[kind], ['nodes', 'direct'])])),
    rows: rows(raw.rows, (row) => ({
      script: file(row.script),
      name: name(row.name),
      ...numbers(row, ['line', 'column', 'nodes', 'direct', 'stack', 'tick_lines']),
      ticks: (Array.isArray(row.ticks) ? row.ticks : [])
        .slice(0, 8)
        .map((t: unknown) => (Array.isArray(t) ? [number(t[0]), number(t[1])] : [null, null])),
    })),
    omitted: numbers(raw.omitted, ['rows', 'direct']),
  };
}

const symbol = (x: unknown) => {
  const s = fields(x);
  return { file: file(s.file), name: name(s.name), line: number(s.line) };
};

function profile(x: Fields) {
  const converted = fields(x.converted);
  return {
    ...numbers(x, ['pid', 'thread', 'requested_us', 'watched_us', 'cpu_us']),
    raw: rawProfile(x.raw),
    converted: {
      completed: flag(converted.completed),
      ...numbers(converted, ['functions', 'project', 'spacing_us', 'omitted']),
      rows: rows(converted.rows, (row) => ({
        ...symbol(row),
        ...numbers(row, ['self_us', 'total_us']),
      })),
    },
  };
}

function merged(x: Fields) {
  return {
    ...numbers(x, ['reports', 'functions', 'project', 'omitted']),
    rows: rows(x.rows, (row) => ({
      reported: symbol(row.reported),
      // The worker writes null for a function without a row. Nothing at all is no such statement.
      merged: row.merged === null ? null : symbol(row.merged),
      known: flag(row.known),
    })),
  };
}

function listed(x: Fields) {
  return {
    ...numbers(x, ['omitted']),
    rows: rows(x.rows, (row) => ({ ...symbol(row.symbol), known: flag(row.known) })),
  };
}

export function scanRecord(session: Pick<Session, 'id' | 'created' | 'scan'>) {
  const { scan } = session;
  let malformed = 0;
  const profiles: Fields[] = [];
  const merges: Fields[] = [];
  const lists: Fields[] = [];
  for (const note of scan.notes.filter((note) => note.startsWith(prefix))) {
    let found: Fields = {};
    try {
      found = fields(JSON.parse(note.slice(prefix.length)));
    } catch {
      // Counted below: evidence that cannot be read is never taken for evidence of absence.
    }
    const long = tooLong(found.rows, fields(found.raw).rows, fields(found.converted).rows);
    if (found.v !== 1 || found.failed === true || long) malformed++;
    else if (found.stage === 'profile') profiles.push(found);
    else if (found.stage === 'merged') merges.push(found);
    else if (found.stage === 'hot') lists.push(found);
    else malformed++;
  }
  return {
    v: 1,
    session: label(session.id),
    created: label(session.created),
    level: label(scan.level ?? ''),
    // Processes that reported, as the worker counted them, to compare with the profiles listed here.
    reports: number(scan.probes),
    spacing_us: us(scan.interval || 0),
    report_read_failed: scan.notes.includes('profile-report-read-failed'),
    malformed,
    profiles: profiles.slice(0, MAX_PROFILES).map(profile),
    profiles_omitted: Math.max(0, profiles.length - MAX_PROFILES),
    merged: merges.length === 1 ? merged(merges[0]!) : null,
    // The list as it left the worker, and below as the session and the planner have it.
    worker_hot: lists.length === 1 ? listed(lists[0]!) : null,
    hot_rows: scan.hot.length,
    hot: scan.hot.slice(0, MAX_ROWS).map((h) => ({
      ...symbol(h.symbol),
      known: flag(h.known),
      sampled: flag(h.sampled),
      self_us: us(h.self),
      total_us: us(h.total),
      calls: number(h.calls),
    })),
  };
}

// A problem of the diagnostics may not change the result of the command. The reader compares the files
// with the tests that ran, so one that is missing here is missing evidence there.
function write(dir: string, file: string, value: unknown) {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), JSON.stringify(value, null, 1) + '\n', { flag: 'wx', mode: 0o600 });
  } catch {
    // Not written: see above.
  }
}

export function saveScanRecord(dir: string, session: Session) {
  let kept = 0;
  try {
    kept = readdirSync(dir).filter((file) => file.startsWith('scan-')).length;
  } catch {
    // The folder is made by the first record.
  }
  if (kept < MAX_RECORDS) write(dir, 'scan-' + label(session.id) + '.json', scanRecord(session));
}

const noMatch = 'No measured function matches --focus ';

/** The scan a plan was refused for, as the planner read it, with how many rows the focus matched in it. */
export function saveFocusFailure(dir: string, session: Session, focus: string, error: unknown) {
  const { scan } = session;
  const at = focus.indexOf('::');
  const matches = scan.hot.filter((h) => symbolId(h.symbol) === focus || h.symbol.name === focus).length;
  const message = error instanceof Error ? error.message : '';
  write(dir, 'focus-failure-' + label(session.id) + '.json', {
    v: 1,
    session: label(session.id),
    kind: matches === 0 && message.startsWith(noMatch) ? 'no-match' : 'other',
    focus: {
      file: sourceIdentity(at < 0 ? '' : focus.slice(0, at)),
      name: name(at < 0 ? focus : focus.slice(at + 2)),
    },
    matches,
    scan: scanRecord(session),
  });
  // The message of the failed test then names its own session, whatever ran before or after it.
  if (error instanceof Error && message.startsWith(noMatch))
    error.message += '\nProfiler session: ' + label(session.id);
}
