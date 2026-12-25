// The sandbox runs the host declares (ADR 0010): one file per run under
// `.sandcastle/sandbox-runs/`, which no sandbox mounts, written by the run
// site as its sandbox starts and withdrawn once the sandbox is closed. A
// sandbox run is going on while its file is there and the process that wrote
// it lives, as lock.ts tells a live process from a dead one or from another
// that got its pid since. Nothing infers a run from logs, locks or the journal.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConfigError } from './config.ts';
import { hostLocksDir, locksDir, sandboxRunsDir } from './host-files.ts';
import { readHostCap } from './host-slots.ts';
import {
  hostSlotLock,
  isLive,
  lockFileName,
  processIdentity,
  slotLock,
  ticketLock,
} from './lock.ts';
import { isRunSiteRole, type RunIdentity } from './site-roles.ts';
import {
  hostStrayKiller,
  sandboxFolder,
  type SandboxFolder,
  type StrayCount,
  type StrayKiller,
  type StrayKills,
} from './stray-processes.ts';

/** What the host declares of one sandbox run. */
export interface SandboxRunDeclaration extends RunIdentity {
  /** The sha the run's clone holds as it starts. */
  readonly sha: string;
  /** When the run started, as an ISO 8601 time. */
  readonly startedAt: string;
  /** The identity of the process that runs it (lock.ts). */
  readonly process: string;
  /** The log Sandcastle writes for the run, or null when it writes none. */
  readonly log: string | null;
  /**
   * The run's own sandcastle-seatbelt-* folder, once its sandbox has started, so the sweep
   * finds the stray processes of a run a tick that died left (ADR 0020); null before, or
   * when the sandbox has none, as noSandbox() has none.
   */
  readonly folder: SandboxFolder | null;
}

/** What a run site tells of its sandbox run; the start and the process are the host's own. */
export type SandboxRunStart = Omit<SandboxRunDeclaration, 'startedAt' | 'process' | 'folder'>;

/** Takes a declaration away; taking it away twice is the same as once. */
export type Withdraw = () => Promise<void>;

/** A run declared. */
export interface DeclaredRun {
  /** Write the run's sandbox folder into its declaration, whole; none once it is withdrawn. */
  recordFolder(folder: SandboxFolder): Promise<void>;
  readonly withdraw: Withdraw;
}

/** Where sandbox runs are declared. */
export interface SandboxRuns {
  /** Declare `run`, whole or not at all, and give what holds its folder and what withdraws it. */
  declare(run: SandboxRunStart): Promise<DeclaredRun>;
}

/** The ending of every declaration's file name; a file being written has another. */
export const DECLARATION_SUFFIX = '.json';
/** The ending of a declaration being written, before it is renamed into place. */
export const WRITING_SUFFIX = '.writing';
/** How long a declaration may take to be written; one left half written longer is a dead tick's. */
export const WRITE_STALE_MS = 30_000;

export interface FileSandboxRunsOptions {
  /** The identity declared as the run's process; by default this process's. */
  readonly identity?: () => Promise<string>;
  readonly now?: () => Date;
}

/** Sandbox runs declared as files in `dir`, shared by every tick of the project. */
export class FileSandboxRuns implements SandboxRuns {
  private readonly dir: string;
  private readonly identity: () => Promise<string>;
  private readonly now: () => Date;

  constructor(
    dir: string,
    { identity = processIdentity, now = () => new Date() }: FileSandboxRunsOptions = {},
  ) {
    this.dir = dir;
    this.identity = identity;
    this.now = now;
  }

  /**
   * Written aside in the same folder, then renamed into place, so a reader
   * never finds a declaration half written. A name of its own per run, so two
   * runs of one ticket and role never share a file.
   */
  async declare(run: SandboxRunStart): Promise<DeclaredRun> {
    const declaration: SandboxRunDeclaration = {
      ticket: run.ticket,
      role: run.role,
      reviewer: run.reviewer,
      sha: run.sha,
      startedAt: this.now().toISOString(),
      process: await this.identity(),
      log: run.log,
      folder: null,
    };
    await mkdir(this.dir, { recursive: true });
    const name = `${run.role}-${run.ticket ?? 'none'}-${randomBytes(6).toString('hex')}`;
    const path = join(this.dir, `${name}${DECLARATION_SUFFIX}`);
    const aside = join(this.dir, `${name}${WRITING_SUFFIX}`);
    const write = async (written: SandboxRunDeclaration) => {
      try {
        await writeFile(aside, `${JSON.stringify(written)}\n`, { flag: 'wx' });
        await rename(aside, path);
      } catch (error) {
        await rm(aside, { force: true });
        throw error;
      }
    };
    await write(declaration);
    let withdrawn = false;
    // A write of the folder still going ends before the withdrawal, so none brings it back.
    let writing: Promise<unknown> = Promise.resolve();
    return {
      recordFolder: async (folder) => {
        if (withdrawn) return;
        const written = write({ ...declaration, folder });
        writing = written.catch(() => undefined);
        await written;
      },
      withdraw: async () => {
        withdrawn = true;
        await writing;
        await rm(path, { force: true });
      },
    };
  }
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

/**
 * What a declaration file holds: the declaration, or null when it holds none whole,
 * and the folder it names when that is no sandbox folder of this host, which then
 * counts as none: no broken declaration can name a path to kill processes by.
 */
interface ReadDeclaration {
  readonly declaration: SandboxRunDeclaration | null;
  readonly refusedFolder: string | null;
}

/** The declaration `content` holds, or null when it holds none whole. */
const parseDeclaration = (content: string): ReadDeclaration => {
  const none = { declaration: null, refusedFolder: null };
  let found: unknown;
  try {
    found = JSON.parse(content);
  } catch {
    return none;
  }
  if (typeof found !== 'object' || found === null) return none;
  const run = found as Record<string, unknown>;
  const ticket = run['ticket'];
  const role = run['role'];
  if (!(ticket === null || (typeof ticket === 'number' && Number.isInteger(ticket)))) return none;
  if (!isText(role) || !isRunSiteRole(role)) return none;
  if (!isTextOrNull(run['reviewer']) || !isTextOrNull(run['log'])) return none;
  if (!isText(run['sha']) || !isText(run['startedAt']) || !isText(run['process'])) return none;
  // A declaration written before it held a folder holds none.
  const named = run['folder'] ?? null;
  if (!isTextOrNull(named)) return none;
  const folder = named === null ? null : sandboxFolder(named);
  return {
    declaration: {
      ticket,
      role,
      reviewer: run['reviewer'],
      sha: run['sha'],
      startedAt: run['startedAt'],
      process: run['process'],
      log: run['log'],
      folder,
    },
    refusedFolder: named !== null && folder === null ? named : null,
  };
};

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * The regular files in `dir` by name, none when there is no `dir`. A folder or a
 * link named like a declaration is none: no run site makes one, and reading it would
 * fail the whole listing or read a file from anywhere else.
 */
const filesIn = async (dir: string): Promise<string[]> => {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
};

/**
 * The file at `path`, or null when there is none, as one withdrawn after the listing,
 * or when it turned into a link or a folder since: it is never followed.
 */
const readIfThere = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, {
      encoding: 'utf8',
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'EISDIR') return null;
    throw error;
  }
};

/** Each declaration file among `names` in `dir`, with what it holds; a file being written is none. */
const declarationsIn = async (
  dir: string,
  names: readonly string[],
): Promise<({ readonly name: string } & ReadDeclaration)[]> => {
  const found = await Promise.all(
    names
      .filter((name) => name.endsWith(DECLARATION_SUFFIX))
      .map(async (name) => {
        const content = await readIfThere(join(dir, name));
        return content === null ? [] : [{ name, ...parseDeclaration(content) }];
      }),
  );
  return found.flat();
};

/** The tickets whose lock a live process holds in the locks folder of `clonePath`. */
const ticketsInWorkOf = async (clonePath: string): Promise<number[]> => {
  const dir = locksDir(clonePath);
  const tickets: number[] = [];
  for (const name of await filesIn(dir)) {
    const ticket = Number(/^ticket-(\d+)\.lock$/.exec(name)?.[1]);
    if (!Number.isSafeInteger(ticket) || name !== lockFileName(ticketLock(ticket))) continue;
    const holder = await readIfThere(join(dir, name));
    if (holder !== null && (await isLive(holder.trim()))) tickets.push(ticket);
  }
  return tickets.sort((a, b) => a - b);
};

/** The sandbox runs going on, and how many of the project's slots a live tick holds. */
export interface SandboxRunsNow {
  /** Each run whose declaration is there and whose process lives, the latest started first. */
  readonly runs: readonly SandboxRunDeclaration[];
  readonly slotsInUse: number;
  /**
   * The host's slots a live tick of any project holds, out of the cap its host.json sets
   * (jhancarlosmj/conductor#51); null with no host folder given, no cap, or a host.json
   * that cannot be read, which the tick itself reports.
   */
  readonly hostSlots: { readonly used: number; readonly cap: number } | null;
  /** The tickets a live tick holds the lock of: those it works on now, a closing included. */
  readonly ticketsInWork: readonly number[];
}

/**
 * The sandbox runs going on in the project's clone at `clonePath`, and the
 * slots up to `slots` and the tickets that a live process holds. A declaration whose process
 * died, or whose pid another process got since, is none: its tick is gone.
 * Only reads: nothing here writes, removes or takes a lock.
 */
export const readSandboxRuns = async ({
  clonePath,
  slots,
  hostDir,
}: {
  readonly clonePath: string;
  readonly slots: number;
  /** The host's folder, `~/.conductor` for a tick; left out, no host slots are read. */
  readonly hostDir?: string;
}): Promise<SandboxRunsNow> => {
  const dir = sandboxRunsDir(clonePath);
  const declared = await declarationsIn(dir, await filesIn(dir));
  const goingOn = await Promise.all(
    declared.map(async ({ declaration }) =>
      declaration !== null && (await isLive(declaration.process)) ? [declaration] : [],
    ),
  );
  const runs = goingOn.flat().sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return {
    runs,
    slotsInUse: await liveSlots(locksDir(clonePath), slots, slotLock),
    hostSlots: hostDir === undefined ? null : await hostSlotsOf(hostDir),
    ticketsInWork: await ticketsInWorkOf(clonePath),
  };
};

/** How many of the `cap` slots named by `name` in the folder of locks `dir` a live process holds. */
const liveSlots = async (
  dir: string,
  cap: number,
  name: (slot: number) => string,
): Promise<number> => {
  let used = 0;
  for (let slot = 0; slot < cap; slot++) {
    const holder = await readIfThere(join(dir, lockFileName(name(slot))));
    if (holder !== null && (await isLive(holder.trim()))) used++;
  }
  return used;
};

/** The host's slots in use out of its cap, or null when the host sets none it can read. */
const hostSlotsOf = async (hostDir: string): Promise<SandboxRunsNow['hostSlots']> => {
  const cap = await readHostCap(hostDir).catch((error: unknown) => {
    if (error instanceof ConfigError) return null;
    throw error;
  });
  if (cap === null) return null;
  return { used: await liveSlots(hostLocksDir(hostDir), cap, hostSlotLock), cap };
};

/**
 * The logs the declarations in the clone at `clonePath` name, sorted, whether their
 * process lives or not. The panel polls it every second to tell when a run's log grows
 * (jhancarlosmj/conductor#35), so it asks no process whether it lives, which costs a
 * `ps` per declaration; a dead tick's declarations last only until the next Sweep.
 * Only reads, as readSandboxRuns does.
 */
export const readDeclaredLogs = async (clonePath: string): Promise<string[]> => {
  const dir = sandboxRunsDir(clonePath);
  const declared = await declarationsIn(dir, await filesIn(dir));
  const logs = declared.flatMap(({ declaration }) => (declaration?.log ? [declaration.log] : []));
  return [...new Set(logs)].sort();
};

/**
 * Remove what ticks that died left in the project's clone at `clonePath`:
 * the stray processes of each run whose process is not live, by the sandbox
 * folder its declaration holds (ADR 0020), then each such declaration, each
 * file there holding none whole, and each one left half written longer ago
 * than a write takes. It
 * never removes the declaration of a run still going, in this tick or in
 * another, nor a folder or a link, which no run site makes. Run as each tick
 * starts, as the run services are swept; a failure is said and stops nothing.
 */
export const sweepSandboxRuns = async (
  clonePath: string,
  {
    log = (line: string) => console.error(line),
    now = () => new Date(),
    strays = hostStrayKiller,
    kills,
  }: {
    readonly log?: (line: string) => void;
    readonly now?: () => Date;
    /** What kills the stray processes of the dead runs (ADR 0020); by default the host's. */
    readonly strays?: StrayKiller;
    /** Where the kills are recorded, for the tick's summary. */
    readonly kills?: StrayKills;
  } = {},
): Promise<void> => {
  const dir = sandboxRunsDir(clonePath);
  try {
    const names = await filesIn(dir);
    const declared = await declarationsIn(dir, names);
    const dead = (
      await Promise.all(
        declared.map(async (found) =>
          found.declaration === null || !(await isLive(found.declaration.process)) ? [found] : [],
        ),
      )
    ).flat();
    // The processes are listed once, and only when a dead run holds a folder. A
    // run's folder is its own, so no process of a run still going is killed.
    const withFolder = dead.flatMap(({ declaration }) =>
      declaration?.folder ? [{ declaration, folder: declaration.folder }] : [],
    );
    const folders = withFolder.map(({ folder }) => folder);
    const killed = folders.length
      ? await strays.kill(folders).catch((error: unknown) => {
          log(`stray processes of runs an earlier tick left were not killed: ${String(error)}`);
          return null;
        })
      : new Map<string, StrayCount>();
    for (const { declaration, folder } of withFolder) {
      if (!killed) continue;
      const { ticket, role, reviewer } = declaration;
      const { killed: count = 0, left = 0 } = killed.get(folder) ?? {};
      kills?.record({ ticket, role, reviewer, killed: count, left, deadTick: true });
    }
    // A folder that is no sandbox folder of the host kills nothing; the summary says so.
    for (const { declaration, refusedFolder } of dead) {
      if (declaration === null || refusedFolder === null) continue;
      const { ticket, role, reviewer } = declaration;
      kills?.record({ ticket, role, reviewer, killed: 0, left: 0, deadTick: true, refusedFolder });
    }
    // A run whose processes could not be killed, or one of which is still alive, stays
    // declared, for the next sweep.
    const gone = dead.map(({ name, declaration }) => {
      const folder = declaration?.folder;
      if (!folder) return [name];
      return killed === null || (killed.get(folder)?.left ?? 0) > 0 ? [] : [name];
    });
    const at = now().getTime();
    const halfWritten = await Promise.all(
      names
        .filter((name) => name.endsWith(WRITING_SUFFIX))
        .map(async (name) => {
          const found = await stat(join(dir, name)).catch(() => null);
          return found && at - found.mtimeMs > WRITE_STALE_MS ? [name] : [];
        }),
    );
    for (const name of [...gone.flat(), ...halfWritten.flat()]) {
      await rm(join(dir, name), { force: true }).catch((error: unknown) => {
        log(`sandbox run ${name} left by an earlier tick was not removed: ${String(error)}`);
      });
    }
  } catch (error) {
    log(`sandbox runs left by an earlier tick were not removed: ${String(error)}`);
  }
};
