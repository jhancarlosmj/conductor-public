// Which git dirs a git command of the host may run in (ADR 0005, ADR 0006): a
// sandbox can write most of its clone's git dir, and git on the host would
// follow what an agent plants there. assertPlainGitDir walks one and refuses
// what git never makes in it. bin/git holds the same rules in sh, for
// Sandcastle's git commands too, and refusalOf reads its refusals; both walks
// answer to the cases of test/git-dir-contract.ts, where a new rule goes first.
import { constants, type Dirent } from 'node:fs';
import { access, lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { foldPath } from './path-fold.ts';

/**
 * Whose clone a git dir is of: a run's, which the host makes without any
 * submodule, so the git dirs of one there are an agent's, or the project's,
 * where they may be a person's.
 */
export type CloneKind = 'run' | 'project';

/** What a git dir holds that git never makes, and only an agent could have left there. */
export type UnsafeKind =
  | 'link'
  | 'fifo'
  | 'socket'
  | 'device'
  | 'alternates'
  | 'commondir'
  | 'modules'
  | 'closed'
  | 'refused';

const DESCRIBED: Record<UnsafeKind, string> = {
  link: 'a symbolic link, which a command of the host would write through',
  fifo: 'a FIFO, which a command of the host would wait on forever',
  socket: 'a socket, which git never makes',
  device: 'a device, which git never makes',
  alternates: 'a list of other repositories to read objects from, any repository of the host',
  commondir:
    "the name of another git dir to read as this one's, which git makes only in an entry of .git/worktrees",
  modules:
    "the git dirs of submodules, which no run's clone has, since the host makes it without any",
  closed:
    'a folder closed to the walk, which may hide a link a command of the host would write through',
  refused: 'something git never makes there, or that names another repository, as bin/git found',
};

/** A git dir that holds what git never makes: no command of the host runs there. */
export class UnsafeGitDirError extends Error {
  readonly path: string;
  readonly kind: UnsafeKind;

  constructor(path: string, kind: UnsafeKind) {
    super(
      `${path} is ${DESCRIBED[kind]}, and only an agent could have left it there: no git command of the Conductor runs in that clone until a person removes it`,
    );
    this.name = 'UnsafeGitDirError';
    this.path = path;
    this.kind = kind;
  }
}

/**
 * `name` folded at least as far as APFS folds it (path-fold.ts), so
 * `.git/Modules` or `objects/info/Alternates` are the names git opens
 * (second review of jhancarlosmj/conductor#7).
 */
const folded = (name: string): string => foldPath(name);

/** The files that make git read objects from another repository. */
const ALTERNATES = new Set(
  [join('objects', 'info', 'alternates'), join('objects', 'info', 'http-alternates')].map(folded),
);

/** What `entry` is when git never makes one: anything but a plain file or folder. */
const unsafeKind = (entry: Dirent): UnsafeKind | null => {
  if (entry.isFile() || entry.isDirectory()) return null;
  if (entry.isSymbolicLink()) return 'link';
  if (entry.isFIFO()) return 'fifo';
  if (entry.isSocket()) return 'socket';
  return 'device';
};

/** Whether a commondir file's text names the git dir it is in: `.`, or `./`. */
const namesItself = (text: string): boolean => ['.', './'].includes(text.replace(/\n$/, ''));

const codeOf = (error: unknown): unknown =>
  error instanceof Error && 'code' in error ? error.code : undefined;

/** null when `error` says the path is gone; throws any other. */
const unlessGone = (error: unknown): null => {
  if (codeOf(error) === 'ENOENT') return null;
  throw error;
};

/**
 * The entries of `folder`, none when it went since the walk saw its name,
 * unless it is the `top` one. Throws UnsafeGitDirError when it cannot be
 * listed or entered: the types readdir gives are known even in a folder that
 * cannot be entered, so that is asked on its own, of the system, which reads ACLs.
 */
const entriesOf = async (folder: string, top: boolean): Promise<Dirent[]> => {
  try {
    await access(folder, constants.R_OK | constants.X_OK);
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (['EACCES', 'EPERM'].includes(String(codeOf(error)))) {
      throw new UnsafeGitDirError(folder, 'closed');
    }
    if (top) throw error;
    unlessGone(error);
    return [];
  }
};

/**
 * Throws UnsafeGitDirError when `gitDir`, or anything in it, is not a plain
 * file or folder (a link, a FIFO, a socket, a device), when it lists other
 * repositories to read objects from, when it names another git dir as its
 * common dir, when it holds the git dirs of submodules and is of a run's
 * `clone`, or when a folder in it cannot be listed or entered, by its mode
 * or by an ACL: git still opens by its name what such a folder hides. What
 * goes while the walk runs, such as another git's lock, is passed over.
 * `gitDir` is a clone's own, never an entry of .git/worktrees.
 * Each folder's entries are read without opening or following any, so a
 * large git dir costs a read of each folder and no more, and a FIFO never
 * blocks it.
 */
export const assertPlainGitDir = async (gitDir: string, clone: CloneKind): Promise<void> => {
  const top = await lstat(gitDir);
  if (!top.isDirectory())
    throw new UnsafeGitDirError(gitDir, top.isSymbolicLink() ? 'link' : 'fifo');
  const folders = [gitDir];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (const entry of await entriesOf(folder, folder === gitDir)) {
      const path = join(folder, entry.name);
      // The hooks are a person's, which no sandbox may write (ADR 0004), and may hold links.
      if (folder === gitDir && entry.name === 'hooks') continue;
      const kind = unsafeKind(entry);
      if (kind) throw new UnsafeGitDirError(path, kind);
      const name = folded(entry.name);
      if (clone === 'run' && folder === gitDir && name === 'modules') {
        throw new UnsafeGitDirError(path, 'modules');
      }
      if (ALTERNATES.has(folded(relative(gitDir, path)))) {
        throw new UnsafeGitDirError(path, 'alternates');
      }
      // A clone's own git dir has one only naming itself, as Sandcastle writes
      // it to mount it read-only: any other would make git read another
      // repository, or the clone above, as this one.
      if (folder === gitDir && name === 'commondir') {
        const text = entry.isFile() ? await readFile(path, 'utf8').catch(unlessGone) : '';
        if (text !== null && !namesItself(text)) throw new UnsafeGitDirError(path, 'commondir');
      }
      if (entry.isDirectory()) folders.push(path);
    }
  }
};

/** How bin/git's refusals read, up to the path each names (bin/git; host-git.test.ts keeps both in step). */
const REFUSED = /^fatal: (\/.*) is not a plain file or folder, or lists other .*\(ADR 0005\)$/;
const UNWALKED =
  /^fatal: the walk of \/.* did not reach all of it: (.*); a folder closed to it may hide .*\(ADR 0005\)$/;
const CLOSED =
  /^(?:cannot enter (\/.*)|find: (\/.*): (?:Permission denied|Operation not permitted))$/;

/**
 * What bin/git refused, from the first line it `said`: UnsafeGitDirError for
 * what it found, 'unwalked' when it could not look, and null when the words
 * are not bin/git's.
 */
export const refusalOf = (said: string): UnsafeGitDirError | 'unwalked' | null => {
  const refused = REFUSED.exec(said)?.[1];
  if (refused) return new UnsafeGitDirError(refused, 'refused');
  const unwalked = UNWALKED.exec(said)?.[1];
  if (unwalked === undefined) return null;
  const closed = CLOSED.exec(unwalked);
  const folder = closed?.[1] ?? closed?.[2];
  return folder ? new UnsafeGitDirError(folder, 'closed') : 'unwalked';
};
