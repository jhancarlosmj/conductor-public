// Every git command the Conductor runs on the host, in one place
// (jhancarlosmj/conductor#6, ADR 0005). From its sandbox an agent can write
// most of the git dir of the clone it works in, and four things there turn a
// command of the host against the host:
// - Files git trusts over the commits themselves, replacements, a
//   commit-graph and a list of shallow commits: hostGitEnv turns each off.
// - A symbolic link where git writes, such as FETCH_HEAD, a reflog or
//   objects/pack, makes the host write through it, outside the clone. So a
//   command in a git dir a sandbox can write first walks it, and refuses to run
//   when it holds anything but plain files and folders (UnsafeGitDirError): a
//   link, or a FIFO git would wait on, or a list of other repositories to read
//   objects from. No fetch writes FETCH_HEAD,
//   no ref update starts a reflog, and every fetch keeps its pack whole.
// - A git dir emptied or removed makes git look for one in the folders above,
//   and the folder a clone of the Conductor's own lies in is the project's
//   clone. So a command names its git dir, and git never looks above it.
// - An object an agent turned into a FIFO makes git wait forever, with the
//   clone's lock held. So every command has a time limit, after which it and
//   every process it started are killed.
// git worktree prune and remove follow a link in .git/worktrees too: the walk
// refuses one before them, and no sandbox mounts a git dir the host prunes
// in, so none can be put back in between (ADR 0006).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { foldPath } from './path-fold.ts';

/**
 * What git trusts in the git dir over the commits themselves. Under
 * refs/replace/* git swaps an object for its replacement wherever it reads
 * one: a reviewer would see one commit while the push sends another. A
 * commit-graph in objects/info, and the list of shallow commits in shallow,
 * both say what a commit's parents are, so a forged one changes what
 * merge-base and rev-list answer (jhancarlosmj/conductor#5). With
 * replacements off, the commit-graph unread and an empty list of shallow
 * commits (no clone is ever shallow), git reads the commits as they are.
 */
export const HOST_GIT_ENV = {
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_SHALLOW_FILE: '/dev/null',
} as const;

/**
 * The git settings every git command on the host gets, whatever a clone's
 * config says: no commit-graph; no reflog started, so no ref update appends
 * to a file an agent put a link at; no automatic gc, whose own worktree prune
 * would follow a link; a fetch keeps its pack, in objects/pack, which no
 * sandbox may write (sandbox-git.ts), and writes no loose object; and no
 * command goes into a submodule. An agent can write its clone's index and
 * .git/modules: a .gitmodules there asking every fetch to recurse would run a
 * git, and its hooks, in a git dir the agent made (the adversarial review of
 * jhancarlosmj/conductor#7). No checkout writes a path a file system opens as
 * .git.
 */
export const HOST_GIT_CONFIG = {
  'core.commitGraph': 'false',
  'core.logAllRefUpdates': 'false',
  'gc.auto': '0',
  'maintenance.auto': 'false',
  'fetch.unpackLimit': '1',
  'transfer.unpackLimit': '1',
  'fetch.recurseSubmodules': 'false',
  'submodule.recurse': 'false',
  'push.recurseSubmodules': 'no',
  // No path HFS+, APFS or NTFS would open as .git, and names in one Unicode
  // form, whatever a clone's own config says. They guard .git alone: every
  // other name a commit holds is checked by path-fold.ts and the copy's
  // .sandcastle is made anew after each checkout (second adversarial review
  // of jhancarlosmj/conductor#8).
  'core.protectHFS': 'true',
  'core.protectNTFS': 'true',
  'core.precomposeUnicode': 'true',
} as const;

/**
 * How every fetch of the host between two clones starts: quiet, with no tags
 * and no FETCH_HEAD, which an agent may have put a link at, and no submodule,
 * whatever a setting given for the one command says.
 */
export const HOST_FETCH = [
  'fetch',
  '--quiet',
  '--no-tags',
  '--no-write-fetch-head',
  '--no-recurse-submodules',
] as const;

/**
 * The work tree of every git command of the host that names no other: a
 * folder root owns and nobody else can write, always empty. Without one, git
 * would take the folder the Conductor runs in as the work tree, and read a
 * .gitmodules or anything else it finds there.
 */
export const EMPTY_WORK_TREE = '/var/empty';

/**
 * `env` with the git settings `config` added after any it already passes
 * through GIT_CONFIG_COUNT. git reads them over every config file, and passes
 * them on to the git commands it starts itself, such as upload-pack.
 */
export const withGitConfig = (
  env: NodeJS.ProcessEnv,
  config: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv => {
  const given = Number(env['GIT_CONFIG_COUNT'] ?? 0) || 0;
  const settings: NodeJS.ProcessEnv = {};
  Object.entries(config).forEach(([key, value], i) => {
    settings[`GIT_CONFIG_KEY_${given + i}`] = key;
    settings[`GIT_CONFIG_VALUE_${given + i}`] = value;
  });
  return {
    ...env,
    ...settings,
    GIT_CONFIG_COUNT: String(given + Object.keys(config).length),
  };
};

/**
 * `env` with HOST_GIT_ENV over it, and HOST_GIT_CONFIG added after any
 * settings it already passes through GIT_CONFIG_COUNT, for a git command on
 * the host.
 */
export const hostGitEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  withGitConfig({ ...env, ...HOST_GIT_ENV }, HOST_GIT_CONFIG);

/**
 * The variables that put bin/git first on PATH, for this process and every
 * one it starts, Sandcastle's git among them: before every command it walks
 * the git dir and refuses one that holds what git never makes there.
 */
export const guardedGitEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({
  PATH: [fileURLToPath(new URL('../bin', import.meta.url)), env['PATH'] ?? ''].join(delimiter),
});

/** What git says when another command holds the .lock file of what it would write. */
const LOCK_BUSY = /Unable to create '[^']*\.lock'|cannot lock ref|\.lock': File exists/i;

export interface RetryOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
}

/**
 * Run a git command again, up to `attempts` times in all, while it fails
 * because a .lock file it needs is busy: the agents commit without any lock
 * of the Conductor's. Any other failure is thrown at
 * once.
 */
export const retryWhileLocked = async <T>(
  command: () => Promise<T>,
  { attempts = 5, delayMs = 200 }: RetryOptions = {},
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await command();
    } catch (error) {
      const busy = LOCK_BUSY.test(error instanceof Error ? error.message : String(error));
      if (!busy || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
};

/** How long a git command of the host may take, unless it is given a time of its own. */
export const GIT_TIMEOUT_MINUTES = 10;

/** How long a first clone of origin may take, a large project included. */
export const CLONE_TIMEOUT_MINUTES = 60;

/** What a git dir holds that git never makes, and only an agent could have left there. */
export type UnsafeKind =
  'link' | 'fifo' | 'socket' | 'device' | 'alternates' | 'commondir' | 'modules';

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
};

/**
 * A git command that ran and ended with a code other than 0: git looked and said no. A
 * command that could not start, ended on a signal or was stopped for taking too long
 * fails with a plain Error instead, since it says nothing of what git found.
 */
export class GitFailedError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = 'GitFailedError';
    this.exitCode = exitCode;
  }
}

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

/** The files that make git read objects from another repository. */
/**
 * `name` folded at least as far as APFS folds it (path-fold.ts), so
 * `.git/Modules` or `objects/info/Alternates` are the names git opens
 * (second review of jhancarlosmj/conductor#7).
 */
const folded = (name: string): string => foldPath(name);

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

export interface WalkOptions {
  /**
   * Whether the git dir may hold the git dirs of submodules: a person's clone
   * may, a run's clone, which the host makes without any, never.
   */
  readonly modules?: boolean;
}

/**
 * Throws UnsafeGitDirError when `gitDir`, or anything in it, is not a plain
 * file or folder (a link, a FIFO, a socket, a device), when it lists other
 * repositories to read objects from, when it names another git dir as its
 * common dir, or, unless `modules` allows it, when it holds the git dirs of
 * submodules. `gitDir` is a clone's own, never an entry of .git/worktrees.
 * Each folder's entries are read without opening or following any, so a
 * large git dir costs a read of each folder and no more, and a FIFO never
 * blocks it.
 */
export const assertPlainGitDir = async (
  gitDir: string,
  { modules = true }: WalkOptions = {},
): Promise<void> => {
  const top = await lstat(gitDir);
  if (!top.isDirectory())
    throw new UnsafeGitDirError(gitDir, top.isSymbolicLink() ? 'link' : 'fifo');
  const folders = [gitDir];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      // The hooks are a person's, which no sandbox may write (ADR 0004), and may hold links.
      if (folder === gitDir && entry.name === 'hooks') continue;
      const kind = unsafeKind(entry);
      if (kind) throw new UnsafeGitDirError(path, kind);
      const name = folded(entry.name);
      if (!modules && folder === gitDir && name === 'modules') {
        throw new UnsafeGitDirError(path, 'modules');
      }
      if (ALTERNATES.has(folded(relative(gitDir, path)))) {
        throw new UnsafeGitDirError(path, 'alternates');
      }
      // A clone's own git dir has one only naming itself, as Sandcastle writes
      // it to mount it read-only: any other would make git read another
      // repository, or the clone above, as this one.
      if (folder === gitDir && name === 'commondir' && !namesItself(await readFile(path, 'utf8'))) {
        throw new UnsafeGitDirError(path, 'commondir');
      }
      if (entry.isDirectory()) folders.push(path);
    }
  }
};

/** Where a git command runs. */
export interface GitPlace {
  /** The git dir itself, so git never looks for one above it. */
  readonly gitDir: string;
  /** Walked before every command (assertPlainGitDir): a git dir a sandbox can write. */
  readonly guarded?: boolean;
  /** Whether the walk lets the git dir hold submodules' git dirs; yes unless false. */
  readonly modules?: boolean;
}

/** A clone a sandbox can write the git dir of, such as the project's clone. */
export const sharedClone = (clonePath: string): GitPlace => ({
  gitDir: join(clonePath, '.git'),
  guarded: true,
});

/**
 * A run's clone (ADR 0006): its sandbox can write the git dir, and the host
 * made it without any submodule, so a .git/modules there is an agent's.
 */
export const runClone = (path: string): GitPlace => ({
  gitDir: join(path, '.git'),
  guarded: true,
  modules: false,
});

/** A clone of the Conductor's own, which no sandbox mounts. */
export const ownClone = (path: string): GitPlace => ({ gitDir: join(path, '.git') });

/**
 * Where a push goes, and what it alone is given to get there: a URL and the
 * settings and variables of that one command, never written to any clone's
 * config. The Conductor's pushes go as its GitHub App (ADR 0019,
 * app-writes.ts); a test pushes to a local origin with ORIGIN_PUSH.
 */
export interface PushTarget {
  readonly url: string;
  readonly config: Readonly<Record<string, string>>;
  readonly env: NodeJS.ProcessEnv;
}

/** Where each push of a clone goes, asked again before each, as a token may have been renewed. */
export type PushTo = () => Promise<PushTarget>;

/** A push to the clone's own origin, as its config says, with nothing added. */
export const ORIGIN_PUSH: PushTo = async () => ({ url: 'origin', config: {}, env: {} });

export interface HostGitOptions {
  /** Settings added for this command alone. */
  readonly config?: Readonly<Record<string, string>>;
  /** Variables added for this command alone. */
  readonly env?: NodeJS.ProcessEnv;
  /** What the command reads on its standard input. */
  readonly input?: string;
  readonly timeoutMs?: number;
  /** Try the command again while a .lock file it needs is busy; on by default. */
  readonly retry?: boolean;
}

/**
 * Runs git on the host in `place`, with hostGitEnv, and resolves to its
 * output. Rejects with the first line git gave, with how long it took when
 * its time ran out, or with UnsafeGitDirError, without running it, when the
 * place is guarded and its git dir holds what git never makes. A command and the processes
 * it starts, such as the upload-pack of a local fetch, share a process group
 * of their own, so the time limit kills them all.
 */
export const hostGit = (
  place: GitPlace | null,
  args: readonly string[],
  options: HostGitOptions = {},
): Promise<string> => {
  const command = subcommand(args);
  if (command === 'gc' || command === 'maintenance') {
    // Their worktree prune, git's own run from git's own folder, follows a link in .git/worktrees.
    return Promise.reject(new Error(`git ${command} never runs on the host: use repack and prune`));
  }
  const once = async () => {
    if (place?.guarded) await assertPlainGitDir(place.gitDir, { modules: place.modules !== false });
    return runGit(place, args, options);
  };
  return options.retry === false ? once() : retryWhileLocked(once);
};

/**
 * `git push --quiet <options> <target> <refspec>` in `place`, the target as
 * `pushTo` gives it now: its URL, and its settings and variables over those of
 * `hostOptions`, for this one command, never written to the clone (ADR 0019).
 * The one way the Conductor pushes.
 */
export const hostPush = async (
  place: GitPlace,
  pushTo: PushTo,
  options: readonly string[],
  refspec: string,
  hostOptions: HostGitOptions = {},
): Promise<void> => {
  const target = await pushTo();
  await hostGit(place, ['push', '--quiet', ...options, target.url, refspec], {
    ...hostOptions,
    config: { ...hostOptions.config, ...target.config },
    env: { ...hostOptions.env, ...target.env },
  });
};

const runGit = (
  place: GitPlace | null,
  args: readonly string[],
  { config, env: extra, input, timeoutMs = GIT_TIMEOUT_MINUTES * 60_000 }: HostGitOptions,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const argv = [...(place ? [`--git-dir=${place.gitDir}`] : []), ...args];
    const base = hostGitEnv({
      ...process.env,
      ...extra,
      ...(place
        ? {
            GIT_CEILING_DIRECTORIES: dirname(dirname(place.gitDir)),
            GIT_WORK_TREE: EMPTY_WORK_TREE,
          }
        : {}),
    });
    const env = config ? withGitConfig(base, config) : base;
    const child = spawn('git', argv, { env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (child.pid !== undefined) running.add(child.pid);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const settle = (error: Error | null, stdout = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      killGroup(child.pid);
      settle(new Error(`git ${args[0]} took longer than ${timeoutMs / 1000} s, and was stopped`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
    child.on('error', (error) => settle(new Error(`git ${args[0]} failed: ${error.message}`)));
    child.on('close', (code, signal) => {
      if (child.pid !== undefined) running.delete(child.pid);
      if (code === 0) return settle(null, Buffer.concat(out).toString());
      const said = Buffer.concat(err).toString().trim().split('\n')[0];
      const message = `git ${args[0]} failed: ${said || `it ended with ${code ?? signal}`}`;
      settle(code === null ? new Error(message) : new GitFailedError(message, code));
    });
  });

/**
 * The process groups of the commands still running. A group of its own
 * outlives this process, so each is killed when this process ends first: on
 * exit, or on a signal that ends it, which is then raised again.
 */
const running = new Set<number>();

const killRunning = () => {
  for (const pid of running) killGroup(pid);
  running.clear();
};

process.on('exit', killRunning);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.once(signal, () => {
    killRunning();
    // With no other listener, this one kept the signal from ending the process.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  });
}

/** git's own options that take their value as the next argument. */
const WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']);

/** The git command `args` run, after git's own options. */
const subcommand = (args: readonly string[]): string | undefined => {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? '';
    if (!arg.startsWith('-')) return arg;
    if (WITH_VALUE.has(arg)) at++;
  }
  return undefined;
};

/** Kill the process group `pid` leads, the command and all it started. */
const killGroup = (pid: number | undefined) => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group ended on its own.
  }
};

export interface OwnCloneOptions {
  /** The project's clone, whose config gives origin's URL, which no sandbox may write. */
  readonly clonePath: string;
  /** Where the clone goes. */
  readonly path: string;
  readonly timeoutMs?: number;
}

/**
 * Clone origin, with no checkout, into a clone of the Conductor's own, made
 * in a folder beside it first, so a tick that dies midway leaves no half a
 * clone. With --no-local, an origin on a local path shares no object file
 * with it, as hard links would, so an object rewritten in place there never
 * changes here. Automatic gc is off: the Conductor runs its own (ADR 0005).
 */
export const cloneOrigin = async ({
  clonePath,
  path,
  timeoutMs = CLONE_TIMEOUT_MINUTES * 60_000,
}: OwnCloneOptions): Promise<void> => {
  const url = (await hostGit(sharedClone(clonePath), ['remote', 'get-url', 'origin'])).trim();
  const made = `${path}.new-${process.pid}-${randomBytes(4).toString('hex')}`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await hostGit(null, ['clone', '--quiet', '--no-local', '--no-checkout', url, made], {
      timeoutMs,
    });
    await hostGit(ownClone(made), ['config', 'gc.auto', '0']);
    await hostGit(ownClone(made), ['config', 'maintenance.auto', 'false']);
    await rename(made, path);
  } finally {
    await rm(made, { recursive: true, force: true });
  }
};
