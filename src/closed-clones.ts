// The cleanup of the clones of tickets a person closed (jhancarlosmj/conductor#87).
// The closing removes a ticket's clone once the Conductor merged it
// (close.ts), and a tick takes up only the closings the journal holds. A
// ticket whose pull request a person merged, as every protected change is,
// or that a person closed by hand, has no such closing, so its clone under
// .sandcastle/runs stayed for ever. Now each tick, as it starts, looks at
// every ticket with a clone of its own and no closing left unfinished. One
// that is closed, under no brake and not another tick's, loses its clone, the
// commit the trusted clone kept for it and its walks once all the work of the
// clone is on the base: no change left uncommitted, no stash, and no commit
// of its local branches or of its HEAD whose patch the base lacks, as
// `git cherry` finds it, so a merge and a rebase both count. Every git
// command runs in the clone through hostGit, walked first, since an agent
// wrote its .git (ADR 0005), and one that fails keeps the clone. A clone kept
// with work off the base is recorded for the doctor, with why; the journal
// stays, and the ticket's branch on origin is the person's who closed it. The
// dry run decides each clone with the same rules, reading the base the
// trusted clone holds, and removes nothing.
import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BrakeError, isBraked, type Brake } from './brake.ts';
import { keptClonesDir, runCloneDir, runExposedDir, runsDir } from './host-files.ts';
import { hostGit, runClone } from './host-git.ts';
import type { Journal } from './journal.ts';
import { ticketLock, type Locks } from './lock.ts';
import { describeError } from './moves.ts';
import { removeTicketFiles } from './repository.ts';
import { RunClones } from './run-clones.ts';
import type { Ticket } from './ticket.ts';
import type { Tracker } from './tracker.ts';
import type { TrustedClone } from './trusted-clone.ts';

/** Where the work of a ticket's clone stands against the base. */
export type CloneWork =
  { readonly inBase: true } | { readonly inBase: false; readonly why: string };

/** What the cleanup reads, the tick and the dry run alike. */
export interface ClosedCloneReads {
  /** The tickets with a folder of their own under .sandcastle/runs. */
  tickets(): Promise<number[]>;
  /** The base the work is judged against: fetched from origin by a tick, as the trusted clone holds it for the dry run. */
  base(): Promise<string>;
  /** Where the work of `ticket`'s clone stands against `base`; a command that fails keeps the clone. */
  work(ticket: number, base: string): Promise<CloneWork>;
}

/** What the tick's cleanup writes, besides what it reads. */
export interface ClosedClones extends ClosedCloneReads {
  /** Remove `ticket`'s clone, its walks and its commit in the trusted clone; nothing on origin. */
  remove(ticket: number): Promise<void>;
  /** Record that `ticket`'s clone is kept, and why, for the doctor; whether that was not on record yet. */
  keep(ticket: number, why: string): Promise<boolean>;
  /** Forget that record, if there is one: the clone is gone, or its ticket open again. */
  unkeep(ticket: number): Promise<void>;
}

/** What the cleanup decides on one ticket's clone, once its ticket is read again. */
export type CloneJudgement =
  | { readonly does: 'open' }
  | { readonly does: 'braked' }
  | { readonly does: 'unread'; readonly why: string }
  | { readonly does: 'remove' }
  | { readonly does: 'keep'; readonly why: string };

/** The tickets whose clone the cleanup looks at: every one with a clone and no closing left unfinished. */
export const cleanupCandidates = async (
  clones: Pick<ClosedCloneReads, 'tickets'>,
  journal: Pick<Journal, 'unfinished'>,
): Promise<number[]> => {
  const unfinished = new Set(await journal.unfinished());
  return (await clones.tickets()).filter((ticket) => !unfinished.has(ticket));
};

/**
 * What the cleanup does with `ticket`'s clone: the one rule the tick and the
 * dry run share. An open ticket keeps it, and so does one under its own brake
 * or one the tracker could not read; a closed one loses it only with all its
 * work on the base, which `base` gives once asked.
 */
export const judgeClone = async (
  ticket: number,
  tracker: Pick<Tracker, 'get'>,
  clones: Pick<ClosedCloneReads, 'work'>,
  base: () => Promise<string>,
): Promise<CloneJudgement> => {
  let read: Ticket;
  try {
    read = await tracker.get(ticket);
  } catch (error) {
    return { does: 'unread', why: describeError(error) };
  }
  if (read.open) return { does: 'open' };
  if (isBraked(read)) return { does: 'braked' };
  const work = await clones.work(ticket, await base());
  return work.inBase ? { does: 'remove' } : { does: 'keep', why: work.why };
};

/**
 * Where the work of the clone at `path` stands against `base`: off it with
 * any change left uncommitted, untracked files included and ignored ones
 * not, with a stash, or with a commit of a local branch or of HEAD whose
 * patch the base lacks, as `offBase` finds it with `git cherry`. Every
 * command runs through hostGit in the clone, which walks its git dir first,
 * with no optional lock, so git status writes no index, and with no look
 * into a submodule, whose git dir would be the agent's alone. A command that
 * fails throws.
 */
export const cloneWorkAt = async (
  path: string,
  baseBranch: string,
  offBase: (sha: string) => Promise<boolean>,
): Promise<CloneWork> => {
  const git = async (...args: string[]) =>
    (await hostGit(runClone(path), args, { env: { GIT_OPTIONAL_LOCKS: '0' } })).trim();
  const changes = await git(
    '--work-tree',
    path,
    'status',
    '--porcelain',
    '--ignore-submodules=all',
    '--untracked-files=normal',
  );
  if (changes) return { inBase: false, why: 'tiene cambios sin commit' };
  if (await git('for-each-ref', '--format=%(objectname)', 'refs/stash')) {
    return { inBase: false, why: 'tiene un stash' };
  }
  const tips = (await git('for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads'))
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha = '', ...name] = line.split(' ');
      return { sha, name: `la rama \`${name.join(' ')}\`` };
    });
  tips.push({ sha: await git('rev-parse', '--verify', 'HEAD^{commit}'), name: 'su `HEAD`' });
  const judged = new Set<string>();
  for (const { sha, name } of tips) {
    if (judged.has(sha)) continue;
    judged.add(sha);
    if (await offBase(sha)) {
      return { inBase: false, why: `${name} tiene commits que no están en \`${baseBranch}\`` };
    }
  }
  return { inBase: true };
};

/** One clone the cleanup kept, or could not clean, and why. */
export interface CleanupNote {
  /** The ticket, or null when the cleanup could not even list the clones. */
  readonly ticket: number | null;
  readonly why: string;
}

/** What a tick's cleanup did. */
export interface CleanupReport {
  /** The tickets whose clone, walks and commit in the trusted clone it removed. */
  readonly removed: readonly number[];
  /**
   * The closed tickets whose clone it kept, as their work is not all on the base, each
   * named only when no earlier tick recorded it for the same reason: the log would
   * otherwise say the same on every tick, and the doctor names them all.
   */
  readonly kept: readonly CleanupNote[];
  /** What failed: each clone it could not clean, the others cleaned all the same. */
  readonly failed: readonly CleanupNote[];
}

/** Whether a cleanup did or found anything the tick's summary says. */
export const cleanupDidSomething = (report: CleanupReport): boolean =>
  report.removed.length > 0 || report.kept.length > 0 || report.failed.length > 0;

/**
 * The tick's cleanup, as it starts: each candidate under its ticket's lock,
 * so a ticket another tick holds is left to it, judged by judgeClone, and
 * removed only once the brake, read again, lets it. A clone that fails is
 * named in the report, and the cleanup goes on with the others: it never
 * throws, and fails no tick.
 */
export const cleanClosedClones = async (
  tracker: Pick<Tracker, 'get'>,
  journal: Pick<Journal, 'unfinished'>,
  clones: ClosedClones,
  brake: Pick<Brake, 'check'>,
  locks: Pick<Locks, 'take'>,
): Promise<CleanupReport> => {
  const removed: number[] = [];
  const kept: CleanupNote[] = [];
  const failed: CleanupNote[] = [];
  let candidates: number[];
  try {
    candidates = await cleanupCandidates(clones, journal);
  } catch (error) {
    return { removed, kept, failed: [{ ticket: null, why: describeError(error) }] };
  }
  // Fetched once, for the first clone of a closed ticket, and only then.
  let base: Promise<string> | undefined;
  const baseOnce = () => (base ??= clones.base());
  for (const ticket of candidates) {
    try {
      const release = await locks.take(ticketLock(ticket));
      if (!release) continue;
      try {
        const judged = await judgeClone(ticket, tracker, clones, baseOnce);
        if (judged.does === 'open') await clones.unkeep(ticket);
        if (judged.does === 'keep') {
          const isNew = await clones.keep(ticket, judged.why);
          if (isNew) kept.push({ ticket, why: judged.why });
        }
        if (judged.does === 'remove') {
          await brake.check(ticket);
          await clones.remove(ticket);
          await clones.unkeep(ticket);
          removed.push(ticket);
        }
      } finally {
        await release();
      }
    } catch (error) {
      if (error instanceof BrakeError) continue;
      failed.push({ ticket, why: describeError(error) });
    }
  }
  return { removed, kept, failed };
};

/** A ticket's clone kept with work off the base, as the tick recorded it for the doctor. */
export interface KeptClone {
  readonly ticket: number;
  readonly why: string;
  /** When the tick last kept it, as an ISO date. */
  readonly at: string;
}

/** The record of `ticket`'s clone kept, in `clonePath`'s kept-clones folder. */
const keptFile = (clonePath: string, ticket: number) =>
  join(keptClonesDir(clonePath), `${ticket}.json`);

/**
 * The clones of closed tickets the ticks keep, with why, each still on the
 * host, by ticket: a record whose clone is gone names nothing. A record that
 * does not read is left out.
 */
export const readKeptClones = async (clonePath: string): Promise<KeptClone[]> => {
  const names = await readdir(keptClonesDir(clonePath)).catch(() => [] as string[]);
  const kept: KeptClone[] = [];
  for (const name of names) {
    const ticket = /^(\d+)\.json$/u.exec(name)?.[1];
    if (!ticket) continue;
    const record = await readFile(join(keptClonesDir(clonePath), name), 'utf8')
      .then((text) => JSON.parse(text) as Partial<KeptClone>)
      .catch(() => null);
    if (!record || record.ticket !== Number(ticket) || typeof record.why !== 'string') continue;
    if (!(await lstat(join(runsDir(clonePath), ticket)).catch(() => null))) continue;
    kept.push({ ticket: record.ticket, why: record.why, at: String(record.at ?? '') });
  }
  return kept.sort((a, b) => a.ticket - b.ticket);
};

export interface HostClosedClonesOptions {
  /** The project's clone, whose .sandcastle holds the runs. */
  readonly clonePath: string;
  readonly baseBranch: string;
  /** The trusted clone, which gives the base and whose objects the check reads it from. */
  readonly trusted: TrustedClone;
}

/**
 * The cleanup's reads on the host, for the dry run: the base as the trusted
 * clone holds it, read with no fetch and no lock, and each clone where it
 * is, without moving it.
 */
export class HostClosedCloneReads implements ClosedCloneReads {
  protected readonly clonePath: string;
  protected readonly baseBranch: string;
  protected readonly trusted: TrustedClone;

  constructor({ clonePath, baseBranch, trusted }: HostClosedClonesOptions) {
    this.clonePath = clonePath;
    this.baseBranch = baseBranch;
    this.trusted = trusted;
  }

  async tickets(): Promise<number[]> {
    const names = await readdir(runsDir(this.clonePath)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[];
      throw error;
    });
    const tickets: number[] = [];
    for (const name of names) {
      if (!/^[1-9]\d*$/u.test(name)) continue;
      const found = await lstat(join(runsDir(this.clonePath), name)).catch(() => null);
      if (found?.isDirectory()) tickets.push(Number(name));
    }
    return tickets.sort((a, b) => a - b);
  }

  async base(): Promise<string> {
    const base = await this.trusted.readBase();
    if (!base) throw new Error('el clon de confianza aún no tiene la base');
    return base;
  }

  async work(ticket: number, base: string): Promise<CloneWork> {
    try {
      const path = await this.placeOf(ticket);
      if (!path) return { inBase: false, why: 'su carpeta no tiene el clon' };
      return await cloneWorkAt(path, this.baseBranch, (sha) =>
        this.trusted.offBase(path, base, sha),
      );
    } catch (error) {
      return { inBase: false, why: `no pude comprobar su trabajo: ${describeError(error)}` };
    }
  }

  /** Where `ticket`'s clone is now: where it stays, or where a tick that died left its sandbox. */
  protected async placeOf(ticket: number): Promise<string | null> {
    for (const path of [
      runCloneDir(this.clonePath, ticket),
      runExposedDir(this.clonePath, ticket),
    ]) {
      if ((await lstat(path).catch(() => null))?.isDirectory()) return path;
    }
    return null;
  }
}

/**
 * The tick's cleanup on the host: the base fetched from origin, each clone
 * moved back first from where a tick that died left its sandbox, as a run
 * does (run-clones.ts), and what the closing removes, but the branch on
 * origin.
 */
export class HostClosedClones extends HostClosedCloneReads implements ClosedClones {
  override base(): Promise<string> {
    return this.trusted.fetchBase();
  }

  protected override async placeOf(ticket: number): Promise<string | null> {
    await new RunClones({ clonePath: this.clonePath, baseBranch: this.baseBranch }).withdraw(
      ticket,
    );
    const path = runCloneDir(this.clonePath, ticket);
    return (await lstat(path).catch(() => null))?.isDirectory() ? path : null;
  }

  async remove(ticket: number): Promise<void> {
    await removeTicketFiles(this.clonePath, this.trusted, ticket);
  }

  async keep(ticket: number, why: string): Promise<boolean> {
    const before = (await readKeptClones(this.clonePath)).find((kept) => kept.ticket === ticket);
    await mkdir(keptClonesDir(this.clonePath), { recursive: true });
    const file = keptFile(this.clonePath, ticket);
    // Never written through a link someone left at the record's name.
    await rm(file, { force: true });
    const record: KeptClone = { ticket, why, at: new Date().toISOString() };
    await writeFile(file, `${JSON.stringify(record)}\n`, { flag: 'wx' });
    return before?.why !== why;
  }

  async unkeep(ticket: number): Promise<void> {
    await rm(keptFile(this.clonePath, ticket), { force: true });
  }
}

/** The size of the folder at `path` as `du` gives it, in kibibytes; null when it cannot be read. */
export const folderKib = (path: string): Promise<number | null> =>
  new Promise((resolve) => {
    execFile('du', ['-sk', path], { timeout: 120_000 }, (error, stdout) => {
      const kib = Number(stdout.split('\t')[0]);
      resolve(error || !Number.isFinite(kib) ? null : kib);
    });
  });

/** `kib` kibibytes as a person reads them: 12 GB, 340 MB, 18 KB. */
export const describeSize = (kib: number): string => {
  const units = ['KB', 'MB', 'GB', 'TB'] as const;
  let size = kib;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  const shown = size >= 10 || unit === 0 ? Math.round(size) : Math.round(size * 10) / 10;
  return `${String(shown).replace('.', ',')} ${units[unit]}`;
};
