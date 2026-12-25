// The Conductor's own code, loaded from its checkout when the worker needs it
// (jhancarlosmj/conductor#3), so the panel reads the journal, the labels, the
// configuration and the files on the host exactly as the ticks that wrote them do. The
// worker loads one module, `src/panel-reads.ts`, which re-exports what the panel reads
// and nothing that reviews or writes (ADR 0011). Orca refuses a relative import outside
// the plugin; an absolute file URL loads with Node's own TypeScript support, the way
// `node src/cli.ts` runs. The runtime keeps a module it loaded for the life of the
// worker, so once the checkout's code changes, as after a `git pull`, the worker says so
// and the panel asks for a restart.
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

/** What the panel reads of the Conductor: `src/panel-reads.ts` of its checkout. */
export type PanelReads = typeof import('#conductor/panel-reads.ts');

export type Conductor = PanelReads & {
  readonly root: string;
  /** The files of the checkout's `src/` the worker loaded, relative to it. */
  readonly codeFiles: readonly string[];
  /** The fingerprint of `codeFiles` when this code was loaded. */
  readonly codeStamp: string;
};

/**
 * The relative modules a module's code imports when it runs: each `import … from`,
 * `export … from` and bare `import '…'`, but not an `import type` or `export type`, which
 * the TypeScript is stripped of before it runs. Read from the code, not from the runtime:
 * Orca's worker runs on Bun, which has no hook into Node's resolution.
 */
const IMPORTS =
  /(?:^|[\s;])(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]/g;

/** The files of `src/` that `entry`, a file of it, loads, and what they load in turn. */
const closureOf = async (src: string, entry: string): Promise<string[]> => {
  const seen = new Set<string>([entry]);
  const pending = [entry];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    // A comment would read as code: the core's own never quotes an import.
    const code = (await readFile(path, 'utf8')).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    for (const [, specifier] of code.matchAll(IMPORTS)) {
      const next = resolve(dirname(path), specifier ?? '');
      if (next.startsWith(src + sep) && !seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  return [...seen].map((path) => relative(src, path)).sort();
};

/** A fingerprint of `files` under the checkout's `src/`: names, sizes and times. */
const codeStampOf = async (root: string, files: readonly string[]): Promise<string> => {
  const hash = createHash('sha1');
  for (const name of files) {
    const found = await stat(join(root, 'src', name)).catch(() => null);
    hash.update(found ? `${name}:${found.size}:${found.mtimeMs}\n` : `${name}:gone\n`);
  }
  return hash.digest('hex');
};

/**
 * The module the panel reads through in `src`: `panel-reads.ts` in a checkout, or the
 * `panel-reads.js` tsc built of it in the installed package, which holds no .ts (ADR 0021).
 */
const entryOf = async (src: string): Promise<string> => {
  const source = join(src, 'panel-reads.ts');
  const built = join(src, 'panel-reads.js');
  return (await stat(source).catch(() => null)) || !(await stat(built).catch(() => null))
    ? source
    : built;
};

const loaded = new Map<string, Promise<Conductor>>();

const load = async (root: string): Promise<Conductor> => {
  // The runtime names each module it loads by its real path, as under /private on macOS.
  const src = await realpath(join(root, 'src'));
  const entry = await entryOf(src);
  const reads = (await import(pathToFileURL(entry).href)) as PanelReads;
  const codeFiles = await closureOf(src, entry);
  return { ...reads, root, codeFiles, codeStamp: await codeStampOf(root, codeFiles) };
};

/**
 * The Conductor at `root`, a checkout holding its `src/`, or the installed package's `dist/`;
 * loaded once per worker.
 */
export const loadConductor = (root: string): Promise<Conductor> => {
  let conductor = loaded.get(root);
  if (!conductor) {
    conductor = load(root);
    // A checkout that failed to load is tried again on the next request.
    conductor.catch(() => loaded.delete(root));
    loaded.set(root, conductor);
  }
  return conductor;
};

/**
 * Whether a file the worker loaded changed since it loaded it. A test, or a module only
 * the ticks load, changes nothing the panel runs, so it asks for no restart.
 */
export const codeChanged = async (conductor: Conductor): Promise<boolean> =>
  (await codeStampOf(conductor.root, conductor.codeFiles)) !== conductor.codeStamp;
