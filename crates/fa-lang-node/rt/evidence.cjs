// fast-anything: bounded evidence about one CPU profile, for FAST_PROBE_PROFILE_DIAGNOSTICS=1 only.
//
// A function can be lost when V8 samples, when the probe turns the samples into functions, or later.
// rawEvidence() counts what V8 returned before convertProfile() moves, renames or filters anything, and
// shares no code with it: its totals cover every node and every sample. convertedEvidence() reads the
// report that is about to be written. Neither keeps the V8 profile, a path outside the project, an
// argument or an environment value, and neither changes what it reads.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

const MAX_ROWS = 16;
const MAX_LINES = 6;
const SPECIAL = new Map([["(root)", "root"], ["(program)", "program"], ["(idle)", "idle"], ["(garbage collector)", "gc"]]);
const CLASSES = ["root", "program", "idle", "gc", "native", "runtime", "probe", "project", "outside", "unplaced"];

const list = (value) => (Array.isArray(value) ? value : []);
const posix = (file) => file.split(path.sep).join("/");

/**
 * Where a script lies, by its location alone: no exclude list, package or source map is asked. "outside" is a
 * script that is known to lie elsewhere. One that may be the project's under another path is "unplaced".
 */
function place(url, roots) {
  if (!url) return { kind: "native" };
  if (/^(?:node|wasm):/.test(url)) return { kind: "runtime" };
  let file = url;
  try {
    if (url.startsWith("file:")) file = fileURLToPath(url);
  } catch {
    return { kind: "unplaced" };
  }
  if (!path.isAbsolute(file)) return { kind: "unplaced" };
  const under = (root) => {
    const rel = path.relative(root, file);
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? posix(rel) : null;
  };
  const known = () => {
    if (under(__dirname)) return { kind: "probe" };
    for (const root of roots) {
      const script = under(root);
      if (script) return { kind: "project", script };
    }
    return null;
  };
  const found = known();
  if (found) return found;
  try {
    file = fs.realpathSync.native(file);
  } catch {
    return { kind: "unplaced" };
  }
  return known() || { kind: "outside" };
}

function rawEvidence(profile, roots) {
  if (!profile || !Array.isArray(profile.nodes)) return { available: false };
  const { nodes } = profile;
  const samples = list(profile.samples);
  const deltas = list(profile.timeDeltas);
  const byId = new Map();
  const parentOf = new Map();
  for (const n of nodes) {
    byId.set(n.id, n);
    for (const c of list(n.children)) parentOf.set(c, n.id);
  }
  const direct = new Map();
  let unknown = 0;
  for (const id of samples) {
    if (byId.has(id)) direct.set(id, (direct.get(id) || 0) + 1);
    else unknown++;
  }

  const classes = Object.fromEntries(CLASSES.map((name) => [name, { nodes: 0, direct: 0 }]));
  const rows = new Map();
  const rowOf = new Map(); // node id -> row, for project scripts
  const places = new Map();
  for (const n of nodes) {
    const frame = n.callFrame || {};
    const url = String(frame.url || "");
    if (!places.has(url)) places.set(url, place(url, roots));
    const at = places.get(url);
    const kind = (!url && SPECIAL.get(frame.functionName)) || at.kind;
    const hits = direct.get(n.id) || 0;
    classes[kind].nodes++;
    classes[kind].direct += hits;
    if (kind !== "project") continue;
    const name = String(frame.functionName || "");
    const key = JSON.stringify([at.script, frame.lineNumber, frame.columnNumber, name]);
    let row = rows.get(key);
    if (!row) {
      row = { script: at.script, line: frame.lineNumber + 1, column: frame.columnNumber + 1, name, nodes: 0, direct: 0, stack: 0, ticks: new Map() };
      rows.set(key, row);
    }
    row.nodes++;
    row.direct += hits;
    for (const t of list(n.positionTicks)) row.ticks.set(t.line, (row.ticks.get(t.line) || 0) + t.ticks);
    rowOf.set(n.id, row);
  }
  // A sample counts once for every function on its stack, however often that function recurs there.
  for (const [id, hits] of direct) {
    const seen = new Set();
    for (let at = id, hops = 0; at !== undefined && hops <= nodes.length; at = parentOf.get(at), hops++) {
      const row = rowOf.get(at);
      if (row) seen.add(row);
    }
    for (const row of seen) row.stack += hits;
  }

  const text = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const ranked = [...rows.values()].sort((a, b) => b.stack - a.stack || text(a.script, b.script) || a.line - b.line || text(a.name, b.name));
  const left = ranked.slice(MAX_ROWS);
  const known = Number.isFinite(profile.startTime) && Number.isFinite(profile.endTime);
  return {
    available: true,
    nodes: nodes.length,
    samples: samples.length,
    unknown_samples: unknown,
    duration_us: known ? profile.endTime - profile.startTime : null,
    deltas: {
      count: deltas.length,
      first_us: deltas.length ? deltas[0] : null,
      max_us: deltas.length ? deltas.reduce((a, b) => Math.max(a, b)) : null,
      sum_us: deltas.reduce((a, b) => a + b, 0),
      nonpositive: deltas.filter((d) => !(d > 0)).length,
    },
    classes,
    rows: ranked.slice(0, MAX_ROWS).map(({ ticks, ...row }) => {
      const lines = [...ticks].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      return { ...row, ticks: lines.slice(0, MAX_LINES), tick_lines: lines.length };
    }),
    omitted: { rows: left.length, direct: left.reduce((sum, row) => sum + row.direct, 0) },
  };
}

function convertedEvidence(report, completed) {
  const functions = list(report.functions);
  const project = functions.filter((f) => f.project).sort((a, b) => b.total_s - a.total_s);
  const us = (seconds) => Math.round(seconds * 1e6);
  return {
    completed,
    functions: functions.length,
    project: project.length,
    // 0 when there were too few samples to measure the real spacing.
    spacing_us: us(report.interval_s || 0),
    rows: project.slice(0, MAX_ROWS).map((f) => ({ file: f.file, line: f.line, name: f.name, self_us: us(f.self_s), total_us: us(f.total_s) })),
    omitted: Math.max(0, project.length - MAX_ROWS),
  };
}

module.exports = { rawEvidence, convertedEvidence };
