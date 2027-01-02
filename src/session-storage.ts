import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from './model.js';
import { atomic, read } from './system.js';

const ordinary = 'session.json';
const gated = 'session-confirmation.json';

// Structured observations from the probe, never arbitrary exception text.
// This module is already loaded for ordinary session storage and checkout:
// opt-in diagnostics must not add another module to that startup boundary.
export const MAX_DIAGNOSTIC_IDENTITIES = 8;

const failedProfileRead = 'the CPU profile could not be read';
const failedProfileReportRead = 'profile-report-read-failed';
const profileSummary =
  /^profile diagnostic stage=raw-(?:unavailable|empty|populated); kind=profile;(?: (?:interval_ms=\d+|samples=(?:\d+|unavailable)|nodes=(?:\d+|unavailable)|known=not-yet-determined);?)+$/;
const profileIdentity =
  /^profile diagnostic stage=raw-identity; identity="([^"\\\r\n]{1,200})"; samples=\d+; known=not-yet-determined$/;
const omittedProfiles = /^profile diagnostic raw identities omitted=\d+$/;

function unsafeSourceIdentity(file: string) {
  // A percent carries an encoded or multiply-encoded URI/path beyond this
  // bounded projection. Resolve it to an explicit unknown instead of letting
  // a URL-shaped or encoded host path evade the textual path boundary.
  return (
    file.includes('%') ||
    /^(?:[\\/]|[A-Za-z]:[\\/]|file:|[A-Za-z][A-Za-z\d+.-]*:\/\/|\.\.[\\/])/i.test(file)
  );
}

type ProfileDiagnosticKind = 'read-failed' | 'report-read-failed' | 'summary' | 'identity' | 'omitted';
export function profileDiagnosticKind(note: string): ProfileDiagnosticKind | undefined {
  if (note.startsWith(failedProfileRead)) return 'read-failed';
  // Unlike a runtime profile.read failure, this is the typed Rust result of
  // reading or decoding its already-written probe report. Keep only the type.
  if (note === failedProfileReportRead) return 'report-read-failed';
  if (profileSummary.test(note)) return 'summary';
  const raw = profileIdentity.exec(note);
  if (raw && !unsafeSourceIdentity(raw[1]!)) return 'identity';
  if (omittedProfiles.test(note)) return 'omitted';
}

/** Filter without dropping measured rows: the probe already caps raw identities at eight. */
function retainedProfileDiagnosticNotes(notes: readonly string[]) {
  const retained: string[] = [];
  for (const note of notes) {
    const kind = profileDiagnosticKind(note);
    if (!kind) continue;
    // Export the existing fixed read message, never any host-specific suffix.
    retained.push(kind === 'read-failed' ? failedProfileRead : note);
  }
  return retained;
}

// The policy persists across resumed searches, fresh drafts and direct verification.
export function confirmationRequired(s: Session) {
  return !!(s.request?.confirm || s.search?.confirm || s.confirmation);
}

export function sessionFile(dir: string) {
  return [ordinary, gated].map((name) => join(dir, name)).find(existsSync);
}

export function readSession(dir: string) {
  for (const name of [ordinary, gated]) {
    try {
      const session = read<Session>(join(dir, name));
      if (name === gated && !confirmationRequired(session))
        throw new Error('The saved session is missing its confirmation policy.');
      return session;
    } catch (error) {
      // The writer can retire the ordinary file while a reader is opening it.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

// This is a projection of the existing session format, not a new resumable schema.
// Omitting root/request/execution is what makes the explicit artifact exportable.
type DiagnosticSession = Pick<Session, 'id' | 'created' | 'scan'>;

export function sourceIdentity(file: string) {
  // Production symbols are relative. Keep an out-of-contract absolute path from
  // turning an opt-in diagnostic artifact into a host-path disclosure.
  if (unsafeSourceIdentity(file)) return '(unresolved)';
  return file.replaceAll(/[\x00-\x20"\\]/g, '_').slice(0, 200);
}

export function saveProfileDiagnosticSession(dir: string, session: Session) {
  const { scan } = session;
  writeSession(dir, {
    id: session.id,
    created: session.created,
    scan: {
      level: scan.level,
      files: scan.files,
      symbols: scan.symbols,
      languages: [...scan.languages],
      seconds: scan.seconds,
      profileSeconds: scan.profileSeconds,
      interval: scan.interval,
      command: '',
      workload: '',
      probes: scan.probes,
      notes: retainedProfileDiagnosticNotes(scan.notes),
      // The normal session bounds its rows. Preserve all of them here; the
      // eight-row UI cap is explicit and reports its omitted count separately.
      hot: scan.hot.map((h) => ({
        ...(h.sampled === undefined ? {} : { sampled: h.sampled }),
        symbol: {
          file: sourceIdentity(h.symbol.file),
          name: h.symbol.name.replaceAll(/[\x00-\x20"\\]/g, '_').slice(0, 200),
          line: h.symbol.line,
        },
        self: h.self,
        total: h.total,
        share: h.share,
        calls: h.calls,
        distinct: h.distinct,
        pure: h.pure,
        known: h.known,
      })),
      issues: [],
      flame: [],
      ports: scan.ports,
      tests: scan.tests,
      runs: scan.runs,
      gain: scan.gain,
    },
  });
}

export function saveSession(dir: string, session: Session) {
  writeSession(dir, session);
}

function writeSession(dir: string, session: Session | DiagnosticSession) {
  const legacy = join(dir, ordinary);
  const isolated = join(dir, gated);
  const confirm = 'request' in session && confirmationRequired(session);
  if (!confirm && !existsSync(legacy) && existsSync(isolated))
    throw new Error('The saved session is missing its confirmation policy.');
  atomic(confirm ? isolated : legacy, JSON.stringify(session, null, 2));
  // Both versions hold the same project writer lock. Retiring the old name is
  // the commit point when converting an existing session: before it, readers
  // see the previous state. After it, 4.0.1 can neither find nor apply the session.
  if (confirm && existsSync(legacy)) unlinkSync(legacy);
}
