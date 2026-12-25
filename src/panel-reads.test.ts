// The seam the Orca panel reads the Conductor through (ADR 0011): what Node loads for
// `panel-reads.ts`, in a process of its own, so no module this suite already loaded
// hides one from the count.
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('.', import.meta.url));

/** Every URL Node resolves while it imports `entry`, a file of `src/`. */
const loadedBy = async (entry: string): Promise<string[]> => {
  const script = `
    import { registerHooks } from 'node:module';
    const seen = new Set();
    registerHooks({
      resolve(specifier, context, next) {
        const resolved = next(specifier, context);
        seen.add(resolved.url);
        return resolved;
      },
    });
    await import(process.argv[1]);
    process.stdout.write(JSON.stringify([...seen]));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '--eval', script, pathToFileURL(`${src}${entry}`).href],
    { encoding: 'utf8' },
  );
  return JSON.parse(stdout) as string[];
};

/** The files of `src/` among `urls`, relative to it. */
const sourcesIn = (urls: readonly string[]): string[] => {
  const prefix = pathToFileURL(src).href;
  return urls.filter((url) => url.startsWith(prefix)).map((url) => url.slice(prefix.length));
};

// A store writes with `write`, a journal with `record`; a property lookup walks the
// prototype chain, so a subclass that inherits either one counts too.
const WRITES = ['write', 'record'] as const;

const hasWriter = (holder: unknown): boolean =>
  holder !== null &&
  (typeof holder === 'object' || typeof holder === 'function') &&
  WRITES.some((name) => typeof (holder as Record<string, unknown>)[name] === 'function');

/** The classes of `journal.ts` that write: a writer re-exported under any name is one. */
type Constructor = abstract new (...args: never[]) => unknown;

/** The classes of the tickets' journal and of the triage journal that write (ADR 0017). */
const journalWriters = async (): Promise<Constructor[]> =>
  (
    [
      ...Object.values(await import('./journal.ts')),
      ...Object.values(await import('./triage-journal.ts')),
    ] as unknown[]
  ).filter(
    (value): value is Constructor =>
      typeof value === 'function' && hasWriter((value as Constructor).prototype),
  );

/** The names of the exports of the module at `entry`, a file of `src/`, that can write. */
const writersIn = async (entry: string): Promise<string[]> => {
  const exports = Object.entries(
    (await import(/* @vite-ignore */ `./${entry}`)) as Record<string, unknown>,
  );
  expect(exports.length).toBeGreaterThan(0);
  const writers = await journalWriters();
  return exports.flatMap(([name, value]) => {
    // A class's instances write through its prototype; any other value through itself.
    const holders = typeof value === 'function' ? [value, value.prototype] : [value];
    const isWriter =
      holders.some(hasWriter) ||
      (typeof value === 'function' &&
        writers.some((writer) => value === writer || value.prototype instanceof writer));
    return isWriter ? [name] : [];
  });
};

describe('panel-reads.ts', () => {
  it('loads no reviewer, no Sandcastle and no module that writes on the tracker, the repository or a run site', async () => {
    const loaded = await loadedBy('panel-reads.ts');
    const sources = sourcesIn(loaded);
    // What the panel replays and reads is there, so the count is of a real load.
    expect(sources).toEqual(expect.arrayContaining(['journal.ts', 'ticket.ts', 'sandbox-runs.ts']));
    expect(sources).not.toContain('review.ts');
    expect(sources).not.toContain('tracker.ts');
    // Of the trackers, only the module that lists and views GitHub issues.
    expect(sources.filter((file) => file.startsWith('trackers/'))).toEqual([
      'trackers/github-issues.ts',
    ]);
    expect(sources).not.toContain('repository.ts');
    expect(sources).not.toContain('run-site.ts');
    expect(loaded.filter((url) => url.includes('@ai-hero/sandcastle'))).toEqual([]);
  });

  it('exports no writer of the journal, under any name', async () => {
    expect(await writersIn('panel-reads.ts')).toEqual([]);
  });

  it('exports the read of a triage proposal, and no writer of the triage journal (jhancarlosmj/conductor#59)', async () => {
    const reads = (await import('./panel-reads.ts')) as Record<string, unknown>;
    expect(typeof reads['readTriageProposal']).toBe('function');
    expect(typeof reads['triageJournalDir']).toBe('function');
  });

  it('finds each writer of the triage journal, under any name (jhancarlosmj/conductor#59)', async () => {
    expect(await writersIn('triage-journal.ts')).toEqual(
      expect.arrayContaining(['TriageJournal', 'MemoryTriageJournal', 'FileTriageJournal']),
    );
    expect(await writersIn('panel-fixtures.ts')).toContain('FileTriageJournal');
  });

  it('finds each writer of the journal, the store and the journals that record', async () => {
    // The check above is only as good as this one.
    expect(await writersIn('panel-fixtures.ts')).toContain('FileStore');
    expect(await writersIn('journal.ts')).toEqual(
      expect.arrayContaining(['FileStore', 'Journal', 'MemoryJournal', 'FileJournal']),
    );
  });

  it('loads nothing more for the GitHub issues than the ticket they map to', async () => {
    const sources = sourcesIn(await loadedBy('trackers/github-issues.ts'));
    // The ticket reads its state from the labels as GitHub compares their names (#65).
    expect(sources).toEqual(['trackers/github-issues.ts', 'ticket.ts', 'label-names.ts']);
  });

  it('counts a module that review.ts would bring in', async () => {
    // The check above is only as good as this count: review.ts brings in the tracker.
    const loaded = await loadedBy('review.ts');
    expect(sourcesIn(loaded)).toEqual(expect.arrayContaining(['review.ts', 'tracker.ts']));
  });
});
