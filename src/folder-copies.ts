// Folders the runs get a copy of their own of, made with clonefile(2) and
// removed when the run ends: the pnpm store (pnpm-store.ts,
// jhancarlosmj/conductor#5) and the trusted clone a reviewer works in
// (trusted-clone.ts, jhancarlosmj/conductor#6). Each copy has an owner file
// naming the process that made it, so a copy whose tick died is removed by a
// later one, and a copy an agent made impossible to remove is moved aside, so
// it never keeps the next one from being made.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { isLive, processIdentity } from './lock.ts';

const execFileAsync = promisify(execFile);

/**
 * Copies `from` to `to` with one clonefile(2), which clones a whole folder on
 * APFS. Node has no binding for it, and cp -c clones file by file, ten times
 * slower on a store of many files; the system's Python reaches it through
 * ctypes.
 */
export const cloneFolder = async (from: string, to: string): Promise<void> => {
  const script = [
    'import ctypes, os, sys',
    'libc = ctypes.CDLL(None, use_errno=True)',
    'if libc.clonefile(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 0) != 0:',
    '    sys.exit(os.strerror(ctypes.get_errno()))',
  ].join('\n');
  await execFileAsync('/usr/bin/python3', ['-I', '-c', script, from, to]);
};

/**
 * A Python script that undoes, in one walk of the folder at its argument,
 * whatever keeps any of it from going: on each folder, before it reads what
 * is inside, and on each file, the flags, the access list and, for a folder,
 * a mode that closes it to its owner. Separate passes of chflags -R and
 * chmod -R each stop at a folder only a later pass opens (the review of the
 * patch for mattpocock/sandcastle#1915). It follows no link, and is run only
 * on a folder no sandbox can reach any more.
 */
const UNPIN_TREE = [
  'import ctypes, os, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'libc.acl_init.restype = ctypes.c_void_p',
  'libc.acl_init.argtypes = [ctypes.c_int]',
  'libc.acl_set_link_np.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p]',
  'empty = libc.acl_init(0)',
  'def unpin(path, folder):',
  '    try: os.chflags(path, 0, follow_symlinks=False)',
  '    except OSError: pass',
  '    libc.acl_set_link_np(os.fsencode(path), 0x100, empty)',
  '    if folder:',
  '        try: os.chmod(path, 0o700, follow_symlinks=False)',
  '        except OSError: pass',
  'unpin(sys.argv[1], True)',
  'folders = [sys.argv[1]]',
  'while folders:',
  '    try: entries = list(os.scandir(folders.pop()))',
  '    except OSError: continue',
  '    for entry in entries:',
  '        inner = entry.is_dir(follow_symlinks=False)',
  '        unpin(entry.path, inner)',
  '        if inner: folders.append(entry.path)',
].join('\n');

/**
 * Undoes what an agent may do to the folder at `path` itself so that it will
 * not move or cannot be entered: flags that make it immutable or
 * append-only, an access list that denies deletion, modes that close it to
 * its owner. Never follows a link at `path`; what is inside is left as it is.
 */
export const unpinFolder = async (path: string): Promise<void> => {
  await execFileAsync('/usr/bin/chflags', ['-h', '0', path]).catch(() => undefined);
  await execFileAsync('/bin/chmod', ['-h', '-N', path]).catch(() => undefined);
  await execFileAsync('/bin/chmod', ['-h', 'u+rwx', path]).catch(() => undefined);
};

/**
 * Removes the folder at `path`, whatever an agent did to it: flags that make
 * a file immutable or append-only, an access list that denies deletion, a
 * folder it may not read, enter or write. It first moves the folder to a name
 * of its own beside it, so a process an agent left running, whose sandbox may
 * write `path` but not the folder above, reaches nothing of it any more
 * (Seatbelt decides by path): it can neither swap a folder inside for a link
 * the removal would follow, nor keep adding files. A folder that will not go
 * is moved back to `path`, for the caller to set aside.
 */
export const removeFolder = async (path: string): Promise<void> => {
  const away = join(dirname(path), `.${basename(path)}.gone-${randomBytes(6).toString('hex')}`);
  await unpinFolder(path);
  try {
    await rename(path, away);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    await execFileAsync('/usr/bin/python3', ['-I', '-c', UNPIN_TREE, away]).catch(() => undefined);
    await rm(away, { recursive: true, force: true });
  } catch (error) {
    await rename(away, path).catch(() => undefined);
    throw error;
  }
};

/** How much `path` holds on disk, as du says it, for the tick's log. */
export const sizeOf = (path: string): Promise<string> =>
  execFileAsync('/usr/bin/du', ['-sh', path]).then(
    ({ stdout }) => stdout.split('\t')[0]?.trim() || 'an unknown size',
    () => 'an unknown size',
  );

/** What a run gets of its copy: what the caller filled its folder with, and how to remove it. */
export type FolderCopy<T> = T & {
  /** Removes the folder, or moves it aside when it will not go. */
  remove(): Promise<void>;
};

/**
 * The run folders under `root`: `runs/` holds one per run, beside its owner
 * file, and `stuck/` those that would not go. The caller holds whatever lock
 * keeps two ticks from removing the same folders at once.
 */
export class FolderCopies {
  private readonly runs: string;
  private readonly stuck: string;
  private readonly label: string;
  private readonly remove: (path: string) => Promise<void>;

  /** `label` names a copy in the tick's log, such as "pnpm store copy". */
  constructor(root: string, label: string, remove: (path: string) => Promise<void> = removeFolder) {
    this.runs = join(root, 'runs');
    this.stuck = join(root, 'stuck');
    this.label = label;
    this.remove = remove;
  }

  /**
   * A copy for a run of this process, the one way a copy is made: the copies
   * whose run died go first, then a new empty folder is made beside its
   * owner file, and `fill` fills it and says what the run gets of it. A fill
   * that fails leaves nothing behind: the folder and its owner go, and the
   * error reaches the caller.
   */
  async copy<T extends object>(fill: (folder: string) => Promise<T>): Promise<FolderCopy<T>> {
    await this.removeDeadCopies();
    const folder = await this.make();
    const remove = () => this.removeCopy(folder);
    try {
      return { ...(await fill(folder)), remove };
    } catch (error) {
      await remove();
      throw error;
    }
  }

  /** A new empty folder for a run of this process, beside its owner file. */
  private async make(): Promise<string> {
    await mkdir(this.runs, { recursive: true });
    const folder = join(this.runs, `${process.pid}-${randomBytes(6).toString('hex')}`);
    // The owner first, so a copy is never left without one to remove it by.
    await writeFile(`${folder}.owner`, await processIdentity());
    await mkdir(folder);
    return folder;
  }

  /** Remove the copies whose run died with its process, and try the stuck ones again. */
  private async removeDeadCopies(): Promise<void> {
    await mkdir(this.runs, { recursive: true });
    for (const name of await readdir(this.runs)) {
      if (!name.endsWith('.owner')) continue;
      const owner = join(this.runs, name);
      const identity = await readFile(owner, 'utf8').catch(() => '');
      if (await isLive(identity)) continue;
      await this.removeCopy(owner.slice(0, -'.owner'.length));
    }
    await this.removeStuckCopies();
  }

  /**
   * Remove a copy and its owner. A copy that will not go is moved aside into
   * `stuck`, and one that will not move either is left: no copy left behind
   * may keep the next one from being made.
   */
  private async removeCopy(folder: string): Promise<void> {
    try {
      await this.remove(folder);
    } catch (error) {
      console.error(`${this.label} ${folder} not removed, moved aside: ${error}`);
      await mkdir(this.stuck, { recursive: true });
      await rename(folder, join(this.stuck, `${Date.now()}-${folder.split('/').at(-1)}`)).catch(
        (moved: unknown) => console.error(`${this.label} ${folder} not moved aside: ${moved}`),
      );
    }
    await rm(`${folder}.owner`, { force: true });
  }

  /**
   * Try again each copy moved aside before, and say in the tick's log, with
   * its size, each one that still will not go.
   */
  private async removeStuckCopies(): Promise<void> {
    const names = await readdir(this.stuck).catch(() => [] as string[]);
    for (const name of names) {
      const path = join(this.stuck, name);
      try {
        await this.remove(path);
      } catch (error) {
        console.error(
          `${this.label} ${path} still not removed, ${await sizeOf(path)} left: ${error}`,
        );
      }
    }
  }
}
