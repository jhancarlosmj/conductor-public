// The stray processes of a sandbox run (ADR 0020, CONTEXT.md, jhancarlosmj/conductor#66).
// seatbelt() starts each run in a process group of its own and kills that
// group, but a process that calls setsid leaves it, as the background commands
// of Claude Code's Bash tool do, and would outlive the run. A process belongs to
// the run when its HOME or TMPDIR lies in the run's own sandcastle-seatbelt-*
// folder, which Sandcastle makes with mkdtemp for each run, when its arguments
// name that folder, or when its working directory is inside it. The host reads
// only its own user's processes, so it never kills one of another user.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { RunIdentity } from './site-roles.ts';

/** The start of the name of every sandbox folder seatbelt() makes, one per run. */
export const SANDBOX_FOLDER_PREFIX = 'sandcastle-seatbelt-';

declare const SANDBOX_FOLDER: unique symbol;

/**
 * A run's own sandcastle-seatbelt-* folder, right in the host's temporary folder,
 * as seatbelt() makes one with mkdtemp: the only path the host kills processes by.
 * Only sandboxFolder makes one, so a declaration a broken tick wrote, naming any
 * other path, such as a home, can never be taken for a run's folder.
 */
export type SandboxFolder = string & { readonly [SANDBOX_FOLDER]: true };

let hostTemp: string | undefined;

/** The host's temporary folder, where Sandcastle makes each run's folder, its links resolved. */
export const hostTempDir = (): string => (hostTemp ??= realpathSync(tmpdir()));

/** `path` as a sandbox folder, or null unless it is one by name, right in `tempDir`. */
export const sandboxFolder = (path: string, tempDir = hostTempDir()): SandboxFolder | null => {
  if (!isAbsolute(path) || normalize(path) !== path || path.endsWith('/')) return null;
  if (dirname(path) !== tempDir) return null;
  const name = basename(path);
  return name.startsWith(SANDBOX_FOLDER_PREFIX) && name.length > SANDBOX_FOLDER_PREFIX.length
    ? (path as SandboxFolder)
    : null;
};

/** How long the host waits for the processes it killed to end. */
export const STRAY_WAIT_MS = 5_000;

/** One process of the host's user, as the listing gives it. */
export interface HostProcess {
  readonly pid: number;
  /** Its command and arguments, joined by spaces, as ps gives them. */
  readonly args: string;
  /** Its environment, each variable as NAME=value, joined by spaces, as ps -E gives it. */
  readonly env: string;
  /** Its working directory, or null when lsof gave none. */
  readonly cwd: string | null;
}

/** Whether `path` is `folder` or lies inside it. */
const isWithin = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** Whether `text` names `folder`, or a path inside it, as a whole path. */
const namesFolder = (text: string, folder: string): boolean => {
  for (let at = text.indexOf(folder); at !== -1; at = text.indexOf(folder, at + 1)) {
    const next = text[at + folder.length];
    if (next === undefined || next === '/' || /[\s'"`;:,)]/u.test(next)) return true;
  }
  return false;
};

/** The values of HOME and TMPDIR in `env`. */
const homeAndTmp = (env: string): string[] =>
  [...env.matchAll(/(?:^|\s)(?:HOME|TMPDIR)=(\S*)/gu)].map((found) => found[1] ?? '');

/** Whether `process` belongs to the sandbox run whose folder is `folder` (ADR 0020). */
export const belongsTo = (process: HostProcess, folder: string): boolean =>
  homeAndTmp(process.env).some((value) => isWithin(value, folder)) ||
  namesFolder(process.args, folder) ||
  (process.cwd !== null && isWithin(process.cwd, folder));

/**
 * The run's sandbox folder for `home`, the HOME seatbelt() gives its sandbox,
 * which it makes as `home` in that folder; null for any other home, such as the
 * host's under noSandbox(), so no process of the host is ever taken for the run's.
 */
export const sandboxFolderOfHome = (home: string, tempDir?: string): SandboxFolder | null => {
  const trimmed = home.trim().replace(/\/+$/u, '');
  if (!isAbsolute(trimmed) || basename(trimmed) !== 'home') return null;
  return sandboxFolder(dirname(trimmed), tempDir);
};

/** What `command` prints; with `partial`, what it printed though it failed, if anything. */
const output = (
  command: string,
  args: readonly string[],
  { partial = false }: { readonly partial?: boolean } = {},
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 256 * 1024 * 1024 }, (error, stdout) => {
      if (error && !(partial && stdout)) reject(error);
      else resolve(stdout);
    });
  });

/**
 * The environment in `withEnv`, a process's line of `ps -E`, given `args`, its
 * line of plain ps: what ps -E adds after the arguments and a space. A line that
 * does not start with them, as when the process changed its arguments between the
 * two listings, gives none, so no argument is ever read as its environment.
 */
export const environmentOf = (args: string, withEnv: string): string =>
  withEnv.startsWith(`${args} `) ? withEnv.slice(args.length + 1) : '';

/** Each line of a `ps -o pid=,command=` listing, by its pid. */
const byPid = (listing: string): Map<number, string> => {
  const lines = new Map<number, string>();
  for (const line of listing.split('\n')) {
    const found = /^\s*(\d+) (.*)$/u.exec(line);
    if (found?.[1]) lines.set(Number(found[1]), found[2] ?? '');
  }
  return lines;
};

/** The working directory of each process in an `lsof -Fpn` listing, by its pid. */
const cwdsOf = (listing: string): Map<number, string> => {
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of listing.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid > 0) cwds.set(pid, line.slice(1));
  }
  return cwds;
};

/**
 * Every process of this host's user, with its arguments, its environment and
 * its working directory: two listings of ps, one with the environment, and one
 * of lsof. ps -E gives the arguments, then the environment.
 */
export const listHostProcesses = async (): Promise<HostProcess[]> => {
  const uid = String(process.getuid?.() ?? '');
  const [plain, withEnv, cwds] = await Promise.all([
    output('ps', ['-x', '-ww', '-U', uid, '-o', 'pid=,command=']),
    output('ps', ['-x', '-ww', '-E', '-U', uid, '-o', 'pid=,command=']),
    // lsof exits 1 when it could not read some process, and still lists the rest.
    output('lsof', ['-a', '-w', '-d', 'cwd', '-u', uid, '-Fpn'], { partial: true }),
  ]);
  const args = byPid(plain);
  const envs = byPid(withEnv);
  const dirs = cwdsOf(cwds);
  return [...args].map(([pid, line]) => ({
    pid,
    args: line,
    env: environmentOf(line, envs.get(pid) ?? ''),
    cwd: dirs.get(pid) ?? null,
  }));
};

/** SIGKILL `pid`; one gone already is none to kill. */
const killProcess = (pid: number): void => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
  }
};

export interface KillStrayOptions {
  readonly list?: () => Promise<readonly HostProcess[]>;
  readonly kill?: (pid: number) => void;
  /** How long to wait for the processes killed to end. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly log?: (line: string) => void;
}

/**
 * Kill, with SIGKILL as Sandcastle kills a run's group, every process of the
 * host's user that belongs to one of `folders`, and wait for them to end: the
 * host lists its processes again until none of them is left, killing any one
 * started meanwhile, for up to `waitMs` after its first kill. It never kills its own process, and
 * lists nothing when there is no folder. Gives, per folder, how many it killed
 * and how many were still alive once `waitMs` had passed.
 */
export const killStrayProcesses = async (
  folders: readonly SandboxFolder[],
  {
    list = listHostProcesses,
    kill = killProcess,
    waitMs = STRAY_WAIT_MS,
    pollMs = 100,
    log = (line: string) => console.error(line),
  }: KillStrayOptions = {},
): Promise<ReadonlyMap<string, StrayCount>> => {
  const killed = new Map<string, Set<number>>(folders.map((folder) => [folder, new Set()]));
  const alive = new Map<string, number>();
  if (!folders.length) return new Map();
  // The wait starts at the first kill: a listing slower than the wait, as on a
  // busy host, never uses it up before anything is killed.
  let deadline: number | undefined;
  for (;;) {
    const listed = (await list()).filter(({ pid }) => pid !== process.pid);
    const left = folders.flatMap((folder) =>
      listed.filter((found) => belongsTo(found, folder)).map(({ pid }) => ({ folder, pid })),
    );
    if (!left.length) break;
    // Each one found is killed before it can be counted as left.
    for (const { folder, pid } of left) {
      killed.get(folder)?.add(pid);
      kill(pid);
    }
    deadline ??= Date.now() + waitMs;
    if (Date.now() > deadline) {
      for (const folder of new Set(left.map(({ folder }) => folder))) {
        const count = left.filter((found) => found.folder === folder).length;
        alive.set(folder, count);
        log(
          `${count} stray process${count === 1 ? '' : 'es'} of ${folder} did not end once killed`,
        );
      }
      break;
    }
    await delay(pollMs);
  }
  return new Map(
    [...killed].map(([folder, pids]) => [
      folder,
      { killed: pids.size, left: alive.get(folder) ?? 0 },
    ]),
  );
};

/** How many processes of a run's folder the host killed, and how many were still alive at the end. */
export interface StrayCount {
  readonly killed: number;
  readonly left: number;
}

/** What kills the stray processes of the runs whose sandbox folders it is given. */
export interface StrayKiller {
  kill(folders: readonly SandboxFolder[]): Promise<ReadonlyMap<string, StrayCount>>;
}

/** The host's own: its processes, SIGKILL, and a wait for them to end. */
export const hostStrayKiller: StrayKiller = { kill: (folders) => killStrayProcesses(folders) };

/** How many stray processes the host killed, and of which sandbox run. */
export interface StrayKill extends RunIdentity, StrayCount {
  /** Whether the run was one a tick that died left, which the sweep found. */
  readonly deadTick: boolean;
  /** The folder a dead run's declaration names that is no sandbox folder of this host: none killed. */
  readonly refusedFolder?: string;
}

/** The kills of one tick, in the order they happened, for its summary. */
export class StrayKills {
  private readonly kills: StrayKill[] = [];

  record(kill: StrayKill): void {
    if (kill.killed > 0 || kill.left > 0 || kill.refusedFolder !== undefined) this.kills.push(kill);
  }

  all(): readonly StrayKill[] {
    return [...this.kills];
  }
}

/** What the tick's summary says of `kill`, without the project's prefix. */
export const strayLine = ({
  ticket,
  role,
  reviewer,
  killed,
  left,
  deadTick,
  refusedFolder,
}: StrayKill): string => {
  const name = [ticket === null ? null : `#${ticket}`, role, reviewer].filter(Boolean).join(' ');
  const what =
    refusedFolder === undefined
      ? `killed ${killed} stray process${killed === 1 ? '' : 'es'} it left` +
        (left > 0 ? `, ${left} still alive after the kill` : '')
      : `no process killed, its declaration names ${JSON.stringify(refusedFolder)}, no sandbox folder of this host`;
  return `${name} run${deadTick ? ' of a tick that died' : ''}: ${what}`;
};
