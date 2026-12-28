// The names nothing published may carry (ADR 0023): one per line of
// `.private-names` at the repository's root, a file git ignores, so the list
// itself is never published. A name matches whatever its case, inside a
// file's text or inside its path.
import { execFile } from 'node:child_process';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

/** The file at a repository's root that holds the private names. */
export const PRIVATE_NAMES_FILE = '.private-names';

/** One place a private name appears: a line of a file, or the file's path when `line` is null. */
export interface PrivateNameHit {
  readonly file: string;
  readonly line: number | null;
  readonly names: readonly string[];
}

/** The names in the text of a `.private-names`: one per line, blank lines left out. */
export const parsePrivateNames = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** The names of `root`'s `.private-names`, or null when it has none. */
export const readPrivateNames = async (root: string): Promise<string[] | null> => {
  try {
    return parsePrivateNames(await readFile(join(root, PRIVATE_NAMES_FILE), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

/**
 * The names a checkout is held to: its own `.private-names` or, in a linked
 * worktree, which git makes without its ignored files, the main checkout's.
 * Null when neither has one, as in an agent's clone.
 */
export const privateNamesFor = async (root: string): Promise<string[] | null> => {
  const own = await readPrivateNames(root);
  if (own) return own;
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  const common = await promisify(execFile)('git', args, { cwd: root }).catch(() => null);
  return common && readPrivateNames(dirname(common.stdout.trim()));
};

/** Every file under `root`, as paths relative to it, `.git` left out. */
const walk = async (root: string, folder = ''): Promise<string[]> => {
  const entries = await readdir(join(root, folder), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (path !== '.git') files.push(...(await walk(root, path)));
    } else {
      files.push(path);
    }
  }
  return files;
};

/** The text of a file to search: a link's target, never what it points at. */
const textOf = async (path: string): Promise<string | null> => {
  try {
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) return await readlink(path);
    return stats.isFile() ? await readFile(path, 'utf8') : null;
  } catch (error) {
    // A file git lists that the checkout no longer has holds nothing to find.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const namesIn = (text: string, names: readonly string[]): string[] => {
  const lower = text.toLowerCase();
  return names.filter((name) => lower.includes(name.toLowerCase()));
};

/**
 * Every path and line of the tree at `root` that carries one of `names`,
 * whatever its case: of `files`, paths relative to `root`, or else of every
 * file under it but `.git`.
 */
export const findPrivateNames = async (
  root: string,
  names: readonly string[],
  files?: readonly string[],
): Promise<PrivateNameHit[]> => {
  const wanted = names.filter(Boolean);
  if (wanted.length === 0) return [];
  const hits: PrivateNameHit[] = [];
  for (const file of files ?? (await walk(root))) {
    const inPath = namesIn(file, wanted);
    if (inPath.length > 0) hits.push({ file, line: null, names: inPath });
    const text = await textOf(join(root, file));
    if (text === null) continue;
    text.split('\n').forEach((content, index) => {
      const found = namesIn(content, wanted);
      if (found.length > 0) hits.push({ file, line: index + 1, names: found });
    });
  }
  return hits;
};

/** A hit as a person reads it: `file:line: names`, or the path's own. */
export const describeHit = (hit: PrivateNameHit): string =>
  hit.line === null
    ? `${hit.file} (en el nombre del fichero): ${hit.names.join(', ')}`
    : `${hit.file}:${hit.line}: ${hit.names.join(', ')}`;
