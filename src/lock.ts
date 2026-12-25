// The locks that let ticks and their tickets overlap. Each ticket a
// tick works is under its own lock, and each ticket at work holds one of the
// project's slots, so no two runs take the same ticket and no more than the
// configured number work at once, whether in one tick or in two. A tick takes
// a ticket's lock before it treats a ticket in agent:queued or agent:running as
// orphaned: a live run holds it. The trusted clone and the wiki each have a
// lock too, held only for the git commands of the host there, never for an
// agent's run: the trusted clone takes its own (trusted-clone.ts,
// jhancarlosmj/conductor#14), and the wiki's is sharedWiki's (shared-clone.ts).
// The project's clone has none: no git command of a ticket runs there
// (jhancarlosmj/conductor#15).
// Every lock is a file holding its holder's identity, its pid and when it
// started, so a lock a dead process left is taken over, even once another
// process has the same pid.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Whether a process with `pid` is alive on this host, whichever it is. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** When the process `pid` started, as ps gives it, or null when there is none. */
const startOf = (pid: number): Promise<string | null> =>
  new Promise((resolve) => {
    execFile('ps', ['-o', 'lstart=', '-p', String(pid)], (error, stdout) => {
      resolve(error ? null : stdout.trim() || null);
    });
  });

/**
 * How the process `pid` is known to the locks and the services it owns: its
 * pid and when it started, so a process that later gets the same pid is
 * another. Null when no process has `pid`.
 */
export const identityOf = async (pid: number): Promise<string | null> => {
  const start = await startOf(pid);
  return start === null ? null : `${pid}@${start}`;
};

let own: Promise<string> | undefined;

/** This process's identity, worked out once. */
export const processIdentity = (): Promise<string> =>
  (own ??= identityOf(process.pid).then((identity) => identity ?? String(process.pid)));

/**
 * Whether the process `identity` names is still running: alive, and started
 * when it says. An identity of a pid alone, from before the start was kept,
 * counts as alive while the pid is.
 */
export const isLive = async (identity: string): Promise<boolean> => {
  const match = /^(\d+)(?:@(.*))?$/.exec(identity.trim());
  const pid = Number(match?.[1]);
  if (!match || !(pid > 0) || !alive(pid)) return false;
  if (match[2] === undefined) return true;
  return (await startOf(pid)) === match[2];
};

/** Lets go of a lock taken. */
export type Release = () => Promise<void>;

/** The file of the lock called `name` in a folder of locks. */
export const lockFileName = (name: string) => `${name}.lock`;

/** The lock a tick holds on a ticket while it works it. */
export const ticketLock = (ticket: number) => `ticket-${ticket}`;
/** One of the project's slots, numbered from 0 up to its cap. */
export const slotLock = (slot: number) => `slot-${slot}`;
/**
 * One of the host's slots, numbered from 0 up to the cap in its host.json, in
 * the host's own folder of locks, which every project on the host shares
 * (jhancarlosmj/conductor#51).
 */
export const hostSlotLock = (slot: number) => `host-slot-${slot}`;
/**
 * The lock on the trusted clone, which only the trusted clone takes, once for
 * each of its operations (trusted-clone.ts).
 */
export const CLONE_LOCK = 'clone';
/** The lock on the project's wiki clone, held while a patch is applied and pushed. */
export const WIKI_LOCK = 'wiki';

/** A takeover older than this belongs to a process that died in it. */
export const TAKEOVER_STALE_MS = 30_000;

/**
 * Write a lock holding this process's identity at `path`, whole or not at
 * all: written aside, then linked into place, which fails if `path` exists. A
 * reader never sees a lock without its holder.
 */
const linkLock = async (path: string): Promise<boolean> => {
  const aside = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  await writeFile(aside, await processIdentity());
  try {
    await link(aside, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await rm(aside, { force: true });
  }
};

/** The identity a lock holds, or null when there is no lock at `path`. */
const holderOf = async (path: string): Promise<string | null> => {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

/**
 * Whether a live process holds each lock of `dir`, read from its file as
 * acquireLock writes it: the lock is never taken, nor the folder made.
 */
export const heldLocks =
  (dir: string) =>
  async (name: string): Promise<boolean> => {
    const holder = await holderOf(join(dir, lockFileName(name)));
    return holder !== null && (await isLive(holder));
  };

/**
 * Make the directory that lets one process at a time take over the lock at
 * `path`. One a process left as it died in a takeover is removed first.
 */
const guardTakeover = async (guard: string): Promise<boolean> => {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(guard);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const since = await stat(guard).then(
      ({ mtimeMs }) => Date.now() - mtimeMs,
      () => 0,
    );
    if (since <= TAKEOVER_STALE_MS) return false;
    await rm(guard, { recursive: true, force: true });
  }
  return false;
};

/**
 * Take over the lock a dead process left at `path`. Only one process at a
 * time may try, under a directory made beside it, and it holds that directory
 * until its own lock is in place, so none removes the lock another has just
 * taken over. Only a lock found dead under the directory is removed: with no
 * lock there, another process may link one in at any moment.
 */
const takeOver = async (path: string): Promise<boolean> => {
  const guard = `${path}.takeover`;
  if (!(await guardTakeover(guard))) return false;
  try {
    const holder = await holderOf(path);
    if (holder !== null && (await isLive(holder))) return false;
    if (holder !== null) await rm(path, { force: true });
    // Awaited here, not returned: the guard must outlast the link.
    return await linkLock(path);
  } finally {
    await rm(guard, { recursive: true, force: true });
  }
};

/**
 * Take the lock at `path` for this process. Returns a release function, or
 * null when a live process holds it. A lock left by a dead process is taken
 * over. The release removes the lock only while it is still this process's.
 */
export const acquireLock = async (path: string): Promise<Release | null> => {
  const taken = (await linkLock(path)) || (await takeOver(path));
  if (!taken) return null;
  return async () => {
    if ((await holderOf(path)) === (await processIdentity())) await rm(path, { force: true });
  };
};

/** A set of named locks shared by whoever works the same project. */
export interface Locks {
  /** Take the lock called `name` now, or null when someone else holds it. */
  take(name: string): Promise<Release | null>;
  /** Run `use` holding the lock called `name`, waiting for it first. */
  hold<T>(name: string, use: () => Promise<T>): Promise<T>;
  /**
   * Whether a live process holds the lock called `name`, read without taking
   * it, for admission (jhancarlosmj/conductor#53). Locks that cannot say read
   * as free: whoever takes one then finds out.
   */
  held?(name: string): Promise<boolean>;
}

/** Whether a live process holds each of `locks`, as far as they can say. */
export const heldOf =
  (locks: Locks) =>
  async (name: string): Promise<boolean> =>
    (await locks.held?.(name)) ?? false;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The waiting half of a set of locks: holders in this process queue for a
 * name, and the one at the front polls until whoever else holds it lets go.
 */
abstract class QueuedLocks implements Locks {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly pollMs: number;

  constructor(pollMs: number) {
    this.pollMs = pollMs;
  }

  abstract take(name: string): Promise<Release | null>;

  async hold<T>(name: string, use: () => Promise<T>): Promise<T> {
    const before = this.queues.get(name) ?? Promise.resolve();
    let leave!: () => void;
    const turn = new Promise<void>((resolve) => {
      leave = resolve;
    });
    const tail = before.then(() => turn);
    this.queues.set(name, tail);
    await before;
    try {
      let release = await this.take(name);
      while (!release) {
        await delay(this.pollMs);
        release = await this.take(name);
      }
      try {
        return await use();
      } finally {
        await release();
      }
    } finally {
      leave();
      if (this.queues.get(name) === tail) this.queues.delete(name);
    }
  }
}

/** Locks as files in `dir`, shared by every tick of the project on this host. */
export class FileLocks extends QueuedLocks {
  private readonly dir: string;

  constructor(dir: string, { pollMs = 100 }: { readonly pollMs?: number } = {}) {
    super(pollMs);
    this.dir = dir;
  }

  async take(name: string): Promise<Release | null> {
    await mkdir(this.dir, { recursive: true });
    return acquireLock(join(this.dir, lockFileName(name)));
  }

  held(name: string): Promise<boolean> {
    return heldLocks(this.dir)(name);
  }
}

/** Locks for one process alone, for a tick that shares its tickets with no other. */
export class MemoryLocks extends QueuedLocks {
  private readonly taken = new Set<string>();

  constructor() {
    super(1);
  }

  async take(name: string): Promise<Release | null> {
    if (this.taken.has(name)) return null;
    this.taken.add(name);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      this.taken.delete(name);
    };
  }

  async held(name: string): Promise<boolean> {
    return this.taken.has(name);
  }
}

/**
 * `target`, with each of `methods` run while holding the lock called `name`,
 * so runs that share it never interleave those calls. The others, which only
 * read, run as they are.
 */
export const serialized = <T extends object>(
  target: T,
  locks: Locks,
  name: string,
  methods: readonly (keyof T & string)[],
): T =>
  new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key);
      if (typeof value !== 'function' || !methods.includes(key as keyof T & string)) {
        return typeof value === 'function' ? value.bind(object) : value;
      }
      return (...args: unknown[]) =>
        locks.hold(name, async () => (value as (...a: unknown[]) => unknown).apply(object, args));
    },
  });
