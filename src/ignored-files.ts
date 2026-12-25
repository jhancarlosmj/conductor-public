// Files git ignores that a run still needs, such as a project's prototype,
// copied into each run's clone before its sandbox starts
// (jhancarlosmj/conductor#4, ADR 0006). They live in a folder of the host that
// no sandbox mounts, `ignoredFilesFrom`, and Seatbelt lets a run read nothing
// outside its clone, so a link would point where the sandbox cannot read: the
// host copies them instead. What the host copies is what the agent can read,
// so the copy follows no symbolic link of the source and refuses a FIFO, a
// socket or a device: nothing outside the configured paths reaches the clone.
// Each path must be one the .gitignore files of the clone's commit ignore,
// read from that commit where no agent writes, never from the clone's files on
// disk nor from an exclude file of the host or of the clone, which an agent
// may write; and it must not be in that commit: nothing copied covers a file
// of the commit or goes into one. Whatever an earlier run left at a path, in
// an agent's clone kept for a resume, is removed without following any link
// and copied again from the source, so the agent never gets a copy it could
// have touched.
import { execFile } from 'node:child_process';
import { constants, type Dirent, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { removeFolder } from './folder-copies.ts';
import { hostGit, ownClone } from './host-git.ts';
import { foldName, foldPath } from './path-fold.ts';

/** Why a path of `ignoredFiles` is not copied. */
export type IgnoredFileProblem =
  'missing' | 'link' | 'fifo' | 'socket' | 'device' | 'not-ignored' | 'in-commit' | 'clone-link';

const DESCRIBED: Record<IgnoredFileProblem, string> = {
  missing: 'is missing from the folder the ignored files come from',
  link: 'is a symbolic link in the folder the ignored files come from, which the copy never follows',
  fifo: 'is a FIFO in the folder the ignored files come from, which the copy refuses',
  socket: 'is a socket in the folder the ignored files come from, which the copy refuses',
  device: 'is a device in the folder the ignored files come from, which the copy refuses',
  'not-ignored': "is not ignored by the .gitignore files of the clone's commit",
  'in-commit': "is in the clone's commit, which the copy never covers",
  'clone-link': 'lies under something in the clone that is not a folder, such as a link',
};

/** A path of `ignoredFiles` that is not copied into a run's clone, and why. */
export class IgnoredFileError extends Error {
  readonly path: string;
  readonly problem: IgnoredFileProblem;

  constructor(path: string, problem: IgnoredFileProblem) {
    super(`${path} ${DESCRIBED[problem]}: no run starts without it`);
    this.name = 'IgnoredFileError';
    this.path = path;
    this.problem = problem;
  }
}

/** What copies a project's ignored files into each run's clone. */
export interface IgnoredFiles {
  /**
   * Throws IgnoredFileError when a path is missing from the source, or holds
   * what the copy refuses, before any clone is opened for the run.
   */
  check(): Promise<void>;
  /**
   * Copies every path into the clone at `runPath`, whose files are
   * those of the commit `sha`, or throws IgnoredFileError.
   */
  copyInto(runPath: string, sha: string): Promise<void>;
}

/** A file a commit holds, as git lists it. */
export interface TreeFile {
  readonly path: string;
  /** git's mode: 100644 or 100755 for a file, 120000 for a link, 160000 for a submodule. */
  readonly mode: string;
}

/**
 * What a commit holds, read where no agent writes, such as the trusted clone
 * (ADR 0005): never the clone on disk, whose files an agent may have
 * changed and left uncommitted.
 */
export interface CommitTree {
  /** Every file the commit `sha` holds. */
  files(sha: string): Promise<readonly TreeFile[]>;
  /** The content of the file at `path` in the commit `sha`. */
  read(sha: string, path: string): Promise<string>;
}

/** A CommitTree read with `git`, a git command in a repository that holds the commits. */
export const gitCommitTree = (git: (...args: string[]) => Promise<string>): CommitTree => ({
  files: async (sha) =>
    (await git('ls-tree', '-r', '-z', '--full-tree', sha))
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf('\t');
        return { mode: line.slice(0, line.indexOf(' ')), path: line.slice(tab + 1) };
      }),
  read: (sha, path) => git('cat-file', 'blob', `${sha}:${path}`),
});

/** One entry of a path to copy, relative to the repository. */
interface Entry {
  readonly path: string;
  readonly kind: 'folder' | 'file';
}

const problemOf = (entry: Dirent | Stats): IgnoredFileProblem | null => {
  if (entry.isFile() || entry.isDirectory()) return null;
  if (entry.isSymbolicLink()) return 'link';
  if (entry.isFIFO()) return 'fifo';
  if (entry.isSocket()) return 'socket';
  return 'device';
};

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** lstat, or null when nothing is there. */
const lstatOrNull = async (path: string) => {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
};

/**
 * Every entry of `path` in `from`, folders before what they hold, read
 * without following or opening any. Each folder above it in `from` must be a
 * folder too, so no link there leads the copy elsewhere.
 */
const walkSource = async (from: string, path: string): Promise<Entry[]> => {
  const parts = path.split('/');
  for (let at = 1; at <= parts.length; at++) {
    const stat = await lstatOrNull(join(from, ...parts.slice(0, at)));
    if (!stat) throw new IgnoredFileError(path, 'missing');
    const problem = problemOf(stat);
    if (problem) throw new IgnoredFileError(parts.slice(0, at).join('/'), problem);
    if (at < parts.length && !stat.isDirectory()) throw new IgnoredFileError(path, 'missing');
    if (at === parts.length && stat.isFile()) return [{ path, kind: 'file' }];
  }
  const entries: Entry[] = [{ path, kind: 'folder' }];
  const folders = [path];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (const entry of await readdir(join(from, folder), { withFileTypes: true })) {
      const inner = `${folder}/${entry.name}`;
      const problem = problemOf(entry);
      if (problem) throw new IgnoredFileError(inner, problem);
      if (entry.isDirectory()) {
        entries.push({ path: inner, kind: 'folder' });
        folders.push(inner);
      } else entries.push({ path: inner, kind: 'file' });
    }
  }
  return entries;
};

/** A name no .gitignore of a project holds, which the check's own exclude file ignores. */
const SENTINEL = '.conductor-ignored-files-sentinel';

/**
 * The paths of `paths` that the .gitignore files of the commit `sha` do not
 * ignore. Those files are written, as the commit holds them, into a folder of
 * the check's own, beside each path, a folder made as a folder, so git judges
 * it as the folder it is. git reads them through a git dir of its own, empty,
 * so neither the clone's info/exclude, which an agent may write, nor the
 * host's excludes file counts: only what the commit itself holds. The
 * sentinel, which that git dir ignores, keeps check-ignore from failing when
 * none is ignored.
 */
const notIgnored = async (
  tree: CommitTree,
  sha: string,
  files: readonly TreeFile[],
  paths: readonly { readonly path: string; readonly kind: Entry['kind'] }[],
): Promise<string[]> => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-ignored-'));
  try {
    await hostGit(null, ['init', '--quiet', dir]);
    await writeFile(join(dir, '.git', 'info', 'exclude'), `/${SENTINEL}\n`);
    const work = join(dir, 'work');
    await mkdir(work);
    // git reads no .gitignore that is a link, so neither does the check. It
    // reads one by any name APFS opens as .gitignore, such as .GITIGNORE,
    // written here under the commit's own name, on the same file system.
    for (const file of files) {
      const name = file.path.split('/').at(-1) ?? '';
      if (foldName(name) !== '.gitignore' || !file.mode.startsWith('100')) continue;
      await mkdir(dirname(join(work, file.path)), { recursive: true });
      await writeFile(join(work, file.path), await tree.read(sha, file.path));
    }
    for (const { path, kind } of paths) {
      if (kind === 'folder') await mkdir(join(work, path), { recursive: true });
      else {
        await mkdir(dirname(join(work, path)), { recursive: true });
        await writeFile(join(work, path), '', { flag: 'a' });
      }
    }
    const output = await hostGit(
      ownClone(dir),
      ['--work-tree', work, 'check-ignore', '--no-index', '-v', '-n', '-z', '--stdin'],
      {
        config: { 'core.excludesFile': '/dev/null' },
        input: [SENTINEL, ...paths.map(({ path }) => path)].map((path) => `${path}\0`).join(''),
      },
    );
    // Four fields to a path: the file of the pattern, its line, the pattern, the path.
    const fields = output.split('\0');
    const left: string[] = [];
    for (let at = 0; at + 3 < fields.length; at += 4) {
      const [source, , pattern, path] = fields.slice(at, at + 4) as [
        string,
        string,
        string,
        string,
      ];
      if (path === SENTINEL) continue;
      if (source === '' || pattern.startsWith('!')) left.push(path);
    }
    return left;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * Throws when the commit holds `path`, or anything but folders above it, such
 * as a link the copy would write through. Case is ignored: on macOS's file
 * system `Prototype/` is `prototype/`.
 */
const assertNotInCommit = (files: readonly TreeFile[], path: string): void => {
  const lower = foldPath(path);
  const parents = lower
    .split('/')
    .slice(0, -1)
    .map((_, at, parts) => parts.slice(0, at + 1).join('/'));
  for (const file of files) {
    const held = foldPath(file.path);
    if (held === lower || held.startsWith(`${lower}/`))
      throw new IgnoredFileError(path, 'in-commit');
    if (parents.includes(held)) throw new IgnoredFileError(path, 'clone-link');
  }
};

/**
 * The folders above `path` in the clone that are not there yet, outermost
 * first. Throws when a folder above it is anything but a folder, such as a
 * link an earlier run left, which the copy would write through.
 */
const foldersToMake = async (runPath: string, path: string): Promise<string[]> => {
  const parts = path.split('/').slice(0, -1);
  for (let at = 1; at <= parts.length; at++) {
    const stat = await lstatOrNull(join(runPath, ...parts.slice(0, at)));
    if (!stat) {
      return parts.slice(at - 1).map((_, more) => join(runPath, ...parts.slice(0, at + more)));
    }
    if (!stat.isDirectory()) throw new IgnoredFileError(path, 'clone-link');
  }
  return [];
};

/**
 * Makes the folder at `path`, one level, its parent already made and checked,
 * and checks right after that it is a folder: a process an earlier run left
 * could swap it for a link the copy would then write through.
 */
const makeFolder = async (path: string, repoPath: string): Promise<void> => {
  await mkdir(path);
  const stat = await lstat(path);
  if (!stat.isDirectory()) throw new IgnoredFileError(repoPath, 'clone-link');
};

/**
 * Removes what an earlier run left at `path`, the commit holding nothing
 * there: a link itself, never what it points at; a file; or a folder, whose
 * links are removed and never followed, whatever flags or permissions the
 * agent put on it.
 */
const removeLeftover = async (path: string): Promise<void> => {
  const stat = await lstatOrNull(path);
  if (!stat) return;
  if (stat.isDirectory()) return removeFolder(path);
  // chflags -h and rm both act on a link itself.
  await new Promise<void>((resolve) => {
    execFile('/usr/bin/chflags', ['-h', '0', path], () => resolve());
  });
  await rm(path, { force: true });
};

/**
 * Copies the file `from` to `to`, a path where nothing is. The source opens
 * without following a link and without waiting on a FIFO, and must then be a
 * plain file; the copy is made new, never written through anything there.
 */
const copyFile = async (from: string, to: string, path: string): Promise<void> => {
  const source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await source.stat();
    const problem = problemOf(stat);
    if (problem) throw new IgnoredFileError(path, problem);
    const target = await open(
      to,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      (stat.mode & 0o777) | 0o600,
    );
    try {
      const buffer = Buffer.alloc(1 << 20);
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        await target.write(buffer, 0, bytesRead);
      }
    } finally {
      await target.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new IgnoredFileError(path, 'link');
    throw error;
  } finally {
    await source.close();
  }
};

export interface IgnoredFilesOptions {
  /** The paths to copy, relative to the repository. */
  readonly paths: readonly string[];
  /** The folder of the host they come from, laid out as the repository. */
  readonly from: string;
  /** Where the commit of each run's clone is read, its .gitignore files among it. */
  readonly tree: CommitTree;
}

/** Copies `paths` from the folder `from` into each run's clone (jhancarlosmj/conductor#4). */
export const ignoredFiles = ({ paths, from, tree }: IgnoredFilesOptions): IgnoredFiles => {
  const walk = async () => {
    const root = await realpath(from).catch((error: unknown) => {
      if (isMissing(error)) throw new IgnoredFileError(from, 'missing');
      throw error;
    });
    const walked: { root: string; entries: Entry[][] } = { root, entries: [] };
    for (const path of paths) walked.entries.push(await walkSource(root, path));
    return walked;
  };
  return {
    async check() {
      await walk();
    },
    async copyInto(runPath, sha) {
      const { root, entries } = await walk();
      const files = await tree.files(sha);
      for (const path of paths) assertNotInCommit(files, path);
      const folders: string[] = [];
      for (const path of paths) folders.push(...(await foldersToMake(runPath, path)));
      const kinds = paths.map((path, at) => ({ path, kind: entries[at]?.[0]?.kind ?? 'file' }));
      // A folder only its files are ignored in is refused, since a
      // .gitignore inside it could take them back.
      const left = await notIgnored(tree, sha, files, kinds);
      if (left[0] !== undefined) throw new IgnoredFileError(left[0], 'not-ignored');
      // The copy is made whole in a folder beside the clone, which no
      // sandbox may write, and each path then moves into the clone in one
      // rename, its folders above checked right before.
      const stage = await mkdtemp(join(dirname(runPath), '.ignored-'));
      try {
        for (const path of paths) {
          await mkdir(dirname(join(stage, path)), { recursive: true });
        }
        for (const entry of entries.flat()) {
          const to = join(stage, entry.path);
          if (entry.kind === 'folder') await makeFolder(to, entry.path);
          else await copyFile(join(root, entry.path), to, entry.path);
        }
        for (const path of paths) await removeLeftover(join(runPath, path));
        // Two paths may share the folders above them.
        for (const folder of new Set(folders)) {
          await makeFolder(folder, relative(runPath, folder));
        }
        for (const path of paths) {
          if ((await foldersToMake(runPath, path)).length > 0) {
            throw new IgnoredFileError(path, 'clone-link');
          }
          await rename(join(stage, path), join(runPath, path));
        }
      } finally {
        await removeFolder(stage);
      }
    },
  };
};

/**
 * The paths among `changed` that lie in one of `ignored`, the project's
 * ignored files: a commit that holds one, which `git add -f` can make, would
 * send a copy of a file that never leaves the host to origin. Case is ignored,
 * as protectedAmong ignores it: on a file system that ignores it, as macOS's
 * does, `Prototype/x.html` lands in `prototype/`.
 */
export const ignoredAmong = (
  changed: readonly string[],
  ignored: readonly string[] = [],
): string[] => {
  const folded = ignored.map(foldPath);
  return changed.filter((path) => {
    const lower = foldPath(path);
    return folded.some((own) => lower === own || lower.startsWith(`${own}/`));
  });
};
