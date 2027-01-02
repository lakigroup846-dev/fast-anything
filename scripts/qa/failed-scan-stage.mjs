// Names the step at which a scan lost the focused function, from the records of that one scan.
//
// collection   -> V8 returned no sample with the function on its stack
// conversion   -> V8 sampled it, the probe's report does not list it
// merge        -> the report lists it, the worker's profile has no row for it
// name-mapping -> its row took another name
// selection    -> the row exists, and the worker's list, the planner's list or its comparison has it not
//
// A step is named only for a whole record. Anything missing, cut short or contradictory gives no step and
// says what is missing: what was not counted is not zero. This says where, never why.
//
// A short program is profiled more than once in one process: one process can leave one profile for each
// run it made, and the worker merges them all. The number of profiles must be that of the merge.
export const target = { file: 'lib.mjs', name: 'unique' };

const unknown = (reason) => ({ stage: null, reason });
const lost = (stage, reason, facts) => ({ stage, reason, facts });
const is = (row, file = row?.file) => file === target.file && row?.name === target.name;
// Another function of the same file, and not the code of the module itself, which V8 leaves without a name.
const sibling = (row) => row.script === target.file && row.name !== target.name && row.name !== '';
const sum = (list, of) => list.reduce((total, x) => total + of(x), 0);

/** The first thing an answer rests on that the records do not have, or undefined when they are whole. */
function absent(failure, scan) {
  const gaps = [];
  const check = (there, what) => {
    if (!there) gaps.push(what);
    return there;
  };
  const counts = (at, of, keys) => {
    for (const key of keys) check(Number.isSafeInteger(of?.[key]) && of[key] >= 0, at + key);
  };
  const texts = (at, of, keys) => {
    for (const key of keys) check(typeof of?.[key] === 'string', at + key);
  };
  const flags = (at, of, keys) => {
    for (const key of keys) check(typeof of?.[key] === 'boolean', at + key);
  };
  const rows = (at, list, each) => {
    if (check(Array.isArray(list), at)) for (const row of list) each(at + '.', row);
  };
  const symbols = (at, row) => texts(at, row, ['file', 'name']);

  counts('failure.', failure, ['matches']);
  counts('', scan, ['reports', 'malformed', 'profiles_omitted', 'hot_rows']);
  flags('', scan, ['report_read_failed']);
  rows('hot', scan.hot, symbols);
  rows('profiles', scan.profiles, (_, { raw, converted }) => {
    flags('raw.', raw, ['available']);
    if (raw?.available) {
      counts('raw.', raw, ['nodes', 'samples', 'unknown_samples']);
      counts('raw.omitted.', raw.omitted, ['rows']);
      for (const kind of new Set(['project', 'unplaced', ...Object.keys(raw.classes ?? {})]))
        counts(`raw.classes.${kind}.`, raw.classes?.[kind], ['nodes', 'direct']);
      rows('raw.rows', raw.rows, (at, row) => {
        texts(at, row, ['script', 'name']);
        counts(at, row, ['nodes', 'direct', 'stack']);
      });
    }
    flags('converted.', converted, ['completed']);
    counts('converted.', converted, ['omitted']);
    rows('converted.rows', converted?.rows, symbols);
  });
  counts('merged.', scan.merged, ['reports', 'omitted']);
  rows('merged.rows', scan.merged?.rows, (at, row) => {
    symbols(at + 'reported.', row.reported);
    if (row.merged !== null) symbols(at + 'merged.', row.merged);
  });
  counts('worker_hot.', scan.worker_hot, ['omitted']);
  rows('worker_hot.rows', scan.worker_hot?.rows, symbols);
  return gaps[0];
}

export function locate(failure, scan) {
  if (!failure) return unknown('no failure record for the session the test named');
  if (!scan) return unknown('no scan record for the session the test named');
  if (failure.session !== scan.session)
    return unknown('the failure and the scan are of different sessions');
  if (failure.kind !== 'no-match' || !is(failure.focus))
    return unknown('another failure than the missing focus');
  // The planner reads the session back from disk: both records must describe the same scan.
  if (JSON.stringify(failure.scan) !== JSON.stringify(scan))
    return unknown('the planner read another scan than the one that was saved');
  if (scan.level !== 'replay') return unknown('the scan has no function profile');
  if (scan.report_read_failed)
    return unknown('a probe report could not be read, and its evidence went with it');
  if (scan.malformed || scan.profiles_omitted)
    return unknown('evidence of a process is unreadable or cut short');
  if (!scan.profiles?.length) return unknown('no process left evidence of its profile');
  // Repeat profiling happens in one process; several processes still leave one profile each.
  if (scan.reports !== 1 && scan.profiles.length !== scan.reports)
    return unknown('not every process that reported left evidence');
  if (!scan.merged) return unknown('the worker left no evidence of its merge');
  if (scan.reports === 1 && scan.merged.reports !== scan.profiles.length)
    return unknown('the worker merged another number of reports');
  if (!scan.worker_hot) return unknown('the worker left no evidence of its list');
  const gap = absent(failure, scan);
  if (gap) return unknown('the evidence has no ' + gap);

  const raws = scan.profiles.map((p) => p.raw);
  if (raws.some((raw) => !raw.available)) {
    return raws.length === 1
      ? lost('collection', 'V8 returned no profile', {})
      : unknown('V8 returned no profile for one of several processes');
  }
  const seen = raws.flatMap((raw) => raw.rows.filter((row) => is(row, row.script)));
  const facts = {
    processes: raws.length,
    samples: sum(raws, (raw) => raw.samples),
    nodes: sum(raws, (raw) => raw.nodes),
    // Time V8 saw in the project and charged to some function of it, whichever that was.
    project_direct: sum(raws, (raw) => raw.classes.project.direct),
    target_nodes: sum(seen, (row) => row.nodes),
    target_direct: sum(seen, (row) => row.direct),
    target_stack: sum(seen, (row) => row.stack),
  };
  const converted = scan.profiles.flatMap((p) => p.converted.rows.filter((row) => is(row)));
  const hot = scan.hot.filter((row) => is(row));
  if (!facts.target_stack) {
    // Absence counts only when nothing was left out of the list and every sample has a known place.
    if (raws.some((raw) => raw.omitted.rows !== 0))
      return unknown('the list of sampled functions is cut short');
    if (raws.some((raw) => raw.unknown_samples !== 0))
      return unknown('samples name nodes the profile does not have');
    if (raws.some((raw) => raw.classes.unplaced.nodes !== 0))
      return unknown('the profile has scripts whose place is not known');
    if (converted.length || hot.length) return unknown('the function is absent from V8 and present later');
    if (raws.some((raw) => raw.rows.some(sibling)))
      return unknown('V8 has the file of the function with another name in it');
    if (!facts.samples) return lost('collection', 'V8 returned a profile without samples', facts);
    return facts.target_nodes
      ? lost('collection', 'V8 knew the function and charged no sample to it', facts)
      : lost('collection', 'no stack V8 sampled has the function', facts);
  }

  if (scan.profiles.some((p) => p.converted.completed !== true))
    return lost('conversion', 'the probe stopped while it converted the profile', facts);
  if (!converted.length) {
    if (scan.profiles.some((p) => p.converted.omitted !== 0))
      return unknown('the list of reported functions is cut short');
    return lost('conversion', 'V8 sampled the function and the probe did not report it', facts);
  }

  const { merged } = scan;
  if (scan.reports !== 1 && merged.reports !== scan.reports)
    return unknown('the worker merged another number of reports');
  const rows = merged.rows.filter((row) => is(row.reported));
  if (!rows.length) {
    if (merged.omitted !== 0) return unknown('the list of merged functions is cut short');
    return lost('merge', 'the worker did not receive the reported function', facts);
  }
  if (rows.every((row) => !row.merged))
    return lost('merge', 'the merged profile has no row for the function', facts);
  if (!rows.some((row) => is(row.merged)))
    return lost('name-mapping', 'the row took the name of another symbol', facts);

  const list = scan.worker_hot;
  if (!list.rows.some((row) => is(row))) {
    if (list.omitted !== 0) return unknown("the worker's list is cut short");
    if (hot.length) return unknown("the function is absent from the worker's list and present later");
    return lost('selection', 'the worker left the merged function out of its list', facts);
  }
  if (hot.length)
    return failure.matches === 0
      ? lost('selection', 'the list has the function and the comparison did not find it', facts)
      : unknown('the function matched, so the focus was not missing');
  if (scan.hot_rows !== scan.hot.length) return unknown('the list of measured functions is cut short');
  return lost('selection', "the engine dropped the function from the worker's list", facts);
}
