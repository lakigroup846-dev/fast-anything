// A second reporter beside the ordinary one: one bounded JSON line for every test that ran. It keeps the
// outcome and the session a missing-focus failure names. An error text, a stack or a path is never kept.
export const missingFocus = 'No measured function matches --focus lib.mjs::unique.';

export function line(type, data) {
  const error = data.details?.error;
  const message = String(error?.cause?.message ?? error?.message ?? '');
  const kind = String(error?.failureType ?? '');
  return {
    // A file that cannot be loaded is reported as a test named after its path.
    test: /^[\w ,'-]{1,120}$/.test(data.name) ? data.name : '(unlisted)',
    status: type === 'test:pass' ? 'pass' : 'fail',
    skipped: data.skip !== undefined || data.todo !== undefined,
    ms: Math.round(data.details?.duration_ms ?? 0),
    failure: type === 'test:pass' ? null : /^[A-Za-z]{1,40}$/.test(kind) ? kind : 'unknown',
    missing_focus: type === 'test:fail' && message.startsWith(missingFocus),
    session: /^Profiler session: ([a-z0-9-]{1,64})$/m.exec(message)?.[1] ?? null,
  };
}

export default async function* report(source) {
  for await (const { type, data } of source)
    if ((type === 'test:pass' || type === 'test:fail') && !data.nesting)
      yield JSON.stringify(line(type, data)) + '\n';
}
