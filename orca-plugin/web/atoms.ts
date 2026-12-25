// The view's state on the web page, as Orca's atoms keep it (ADR 0022): `atom`, `derived`,
// `read`, `set` and `update`, with the same signatures. A change asks the page to draw again,
// once for any number of changes in a turn. A keyed atom persisted for the plugin or the
// workspace lives in the page's storage, under its key, with its version, so `migrate`
// works as it does in Orca.

export type ReadonlyAtom<T> = { readonly __orcaAtom: T };
export type Atom<T> = ReadonlyAtom<T> & { readonly __orcaWritable: true };
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type PersistScope = 'memory' | 'plugin' | 'workspace' | 'storage';
export type AtomOptions<T> = {
  persist?: PersistScope;
  version?: number;
  migrate?: (stored: JsonValue, fromVersion: number) => T;
};

/** Where persisted atoms are kept: the page's localStorage, or a stand-in in tests. */
export type AtomStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

type Cell = {
  value: unknown;
  readonly initial: unknown;
  readonly key: string | null;
  readonly options: AtomOptions<unknown>;
  readonly compute?: () => unknown;
};

const cells: Cell[] = [];
let storage: AtomStorage | null = null;
let rendering = false;
let onChange: () => void = () => {};

const cellOf = (atom: ReadonlyAtom<unknown>): Cell => atom as unknown as Cell;
const storageKey = (key: string) => `conductor.panel.${key}`;
const persisted = (cell: Cell): boolean =>
  cell.key !== null && (cell.options.persist ?? 'memory') !== 'memory';

export function atom<T>(initial: T): Atom<T>;
export function atom<T>(key: string, initial: T, options?: AtomOptions<T>): Atom<T>;
export function atom<T>(...args: [T] | [string, T, AtomOptions<T>?]): Atom<T> {
  const keyed = args.length > 1;
  const cell: Cell = keyed
    ? {
        value: args[1],
        initial: args[1],
        key: args[0] as string,
        options: (args[2] ?? {}) as AtomOptions<unknown>,
      }
    : { value: args[0], initial: args[0], key: null, options: {} };
  cells.push(cell);
  if (storage) load(cell);
  return cell as unknown as Atom<T>;
}

export function derived<T>(compute: () => T): ReadonlyAtom<T> {
  const cell: Cell = { value: undefined, initial: undefined, key: null, options: {}, compute };
  return cell as unknown as ReadonlyAtom<T>;
}

export function read<T>(atom: ReadonlyAtom<T>): T {
  const cell = cellOf(atom);
  return (cell.compute ? cell.compute() : cell.value) as T;
}

export function set<T>(atom: Atom<T>, value: T): void {
  if (rendering) throw new Error('set() was called while the panel was drawing');
  const cell = cellOf(atom);
  if (Object.is(cell.value, value)) return;
  cell.value = value;
  if (persisted(cell) && storage && cell.key !== null) {
    storage.setItem(
      storageKey(cell.key),
      JSON.stringify({ version: cell.options.version ?? 1, value }),
    );
  }
  onChange();
}

export function update<T>(atom: Atom<T>, updater: (previous: T) => T): void {
  set(atom, updater(read(atom)));
}

function load(cell: Cell): void {
  if (!persisted(cell) || !storage || cell.key === null) return;
  const text = storage.getItem(storageKey(cell.key));
  if (text === null) return;
  try {
    const stored = JSON.parse(text) as { version?: number; value: JsonValue };
    const fromVersion = stored.version ?? 1;
    const version = cell.options.version ?? 1;
    if (fromVersion === version) cell.value = stored.value;
    else if (cell.options.migrate) cell.value = cell.options.migrate(stored.value, fromVersion);
  } catch {
    // A value the page cannot read is no value: the atom keeps its initial one.
  }
}

/**
 * A new run of the panel: every atom back to its initial value, persisted ones then read
 * from `atomStorage`, and `changed` told of each change from now on.
 */
export function startAtoms(atomStorage: AtomStorage, changed: () => void): void {
  storage = atomStorage;
  onChange = changed;
  for (const cell of cells) {
    cell.value = cell.initial;
    load(cell);
  }
}

/** Runs `draw` with `set` refused, as Orca refuses it while the panel draws. */
export function whileDrawing<T>(draw: () => T): T {
  rendering = true;
  try {
    return draw();
  } finally {
    rendering = false;
  }
}
