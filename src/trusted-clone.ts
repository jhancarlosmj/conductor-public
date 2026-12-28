// The trusted clone (ADR 0005, jhancarlosmj/conductor#6). From its sandbox an
// agent can write the objects of its own clone, and git reads a loose
// object rewritten in place without checking its hash: a policy with no
// protected path, a softened reviewer, a tree of the base that hides what the
// agent changed. So everything the Conductor reads to decide, and every
// checkout a reviewer works on, comes from a clone of origin of its own, which
// no sandbox mounts. It fetches the base from origin alone, and takes an
// agent's commit from the ticket's own clone with every object it lacks
// checked against its hash, as any fetch does; an object of the base that an
// agent rewrote never reaches it, since it already holds the base's own. A
// fetch that a rewritten object leaves short fails, and the commit is not
// read. No read takes a commit from the project's clone (#22).
//
// No sandbox works in it: each run works in a copy of it of its own, which
// the run site makes (run-site.ts, ADR 0006).
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig } from './config.ts';
import { trustedCloneDir } from './host-files.ts';
import {
  cloneOrigin,
  GitFailedError,
  HOST_FETCH,
  hostGit,
  hostPush,
  ORIGIN_PUSH,
  ownClone,
  runClone,
  type GitPlace,
  type PushTo,
} from './host-git.ts';
import { assertPlainGitDir } from './safe-git-dir.ts';
import type { CommitInfo } from './attribution.ts';
import { cloneFolder, removeFolder } from './folder-copies.ts';
import { gitCommitTree, type CommitTree, type TreeFile } from './ignored-files.ts';
import { CLONE_LOCK, type Locks } from './lock.ts';
import { shellCommand } from './pnpm-store.ts';
import { baseFetchArgs, fetchedBase, SHA } from './shared-clone.ts';

/** A branch name a person's `git push` reads as one: no option, no `..`, no ref syntax. */
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/;

/**
 * The settings of the fetch that takes an agent's commit from the project's
 * clone. Its upload-pack serves a commit no ref names, and every object
 * received is checked for a malformed one, beyond the hash every fetch checks.
 */
const COMMIT_FETCH_CONFIG = {
  'uploadpack.allowAnySHA1InWant': 'true',
  'transfer.fsckObjects': 'true',
} as const;

/**
 * How often the trusted clone drops what no ref reaches: the commits of the
 * tickets it forgot. A ticket's own ref keeps its last received commit until
 * then, and a read of a commit the clone no longer holds throws.
 */
export const GC_EVERY_HOURS = 24;

/** What an error says, whatever was thrown. */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * A read of a commit the trusted clone does not hold, which it takes from no
 * clone but a ticket's own, through receive (jhancarlosmj/conductor#22).
 */
export class NotInTrustedCloneError extends Error {
  readonly sha: string;

  constructor(sha: string) {
    super(
      `${sha} is not in the trusted clone, which takes a commit only from a ticket's own clone: receive it from there first`,
    );
    this.name = 'NotInTrustedCloneError';
    this.sha = sha;
  }
}

/** The ref the trusted clone keeps `ticket`'s last received commit under. */
export const ticketRef = (ticket: number): string => {
  if (!Number.isSafeInteger(ticket) || ticket <= 0) {
    throw new Error(`${JSON.stringify(ticket)} is not a ticket`);
  }
  return `refs/conductor/tickets/${ticket}`;
};

/** Where a commit stands against the base on origin. */
export interface Standing {
  /**
   * On top of the base, so it may merge; behind it, because the base moved
   * on; or already in it, the base itself included.
   */
  readonly place: 'on-top' | 'behind' | 'in-base';
  /** The base it was read against. */
  readonly base: string;
  /** Where the commit left the base: `base` when on top, the commit itself when in it. */
  readonly fork: string;
}

const FIELD = '\x1f';
const RECORD = '\x1e';

export interface TrustedCloneOptions {
  /** Where the trusted clone lives, which no sandbox mounts. */
  readonly path: string;
  /** The project's clone, where origin's URL is read. */
  readonly clonePath: string;
  /** The branch on origin the base comes from. */
  readonly baseBranch: string;
  /** How long each git command may take; by default host-git.ts's time. */
  readonly timeoutMs?: number;
  /** The locks every tick of the project shares; the clone's lock is one of them. */
  readonly locks: Locks;
  /**
   * Where each push goes: as the Conductor's GitHub App in a tick (ADR 0019),
   * to origin itself when left out, as a test with a local origin does. Every
   * read, a fetch or the tip of a branch, stays on origin.
   */
  readonly pushTo?: PushTo;
}

/**
 * What the trusted clone does, known to the rest of the Conductor only so:
 * no caller runs git in it or reads where it lives, but for the copy a run
 * site makes of it (jhancarlosmj/conductor#14). A read of a commit the clone
 * lacks throws: only receive takes one, from a ticket's own clone, every
 * object checked against its hash (jhancarlosmj/conductor#22).
 */
export interface TrustedOperations {
  /**
   * Fetch the base branch from origin and return the sha origin gave for it.
   * Once a day, it drops the agents' commits first (GC_EVERY_HOURS).
   */
  fetchBase(): Promise<string>;
  /** The sha the trusted clone last fetched for the base, or a new fetch's when it has none yet. */
  lastBase(): Promise<string>;
  /**
   * Take the commit `sha` from the run's clone at `from`, unless the trusted
   * clone holds it already. Throws when it does not come intact, and, with no
   * `from`, when the trusted clone does not hold it.
   */
  fetchCommit(sha: string, from?: string): Promise<void>;
  /** Take `ticket`'s commit `sha` from its run's clone at `from`, and keep it until forgotten. */
  receive(ticket: number, sha: string, from: string): Promise<void>;
  /** Let the commits of `ticket`'s agent go at the next gc: its ticket is closed. */
  forget(ticket: number): Promise<void>;
  /** A file's content at `sha`. */
  readFile(sha: string, path: string): Promise<string>;
  /** Whether the commit `sha` holds a file at `path`. */
  hasFile(sha: string, path: string): Promise<boolean>;
  /** Every file the commit `sha` holds, with its mode. */
  listFiles(sha: string): Promise<readonly TreeFile[]>;
  /** The paths `sha` changes since it left `base`, renames as delete plus add. */
  changedFiles(base: string, sha: string): Promise<string[]>;
  /** The paths any commit on `sha` that `base` lacks changes, each once. */
  touchedFiles(base: string, sha: string): Promise<string[]>;
  /** The commits on `sha` that `base` lacks, oldest first. */
  commits(base: string, sha: string): Promise<CommitInfo[]>;
  /** Where `sha` stands against `base`, or against the base fetched from origin now. */
  standing(sha: string, base?: string): Promise<Standing>;
  /** The sha of `branch` on origin, or '' when origin has no such branch. */
  remoteTip(branch: string): Promise<string>;
  /**
   * A commit of the host's own on top of `parent`, with `files` (path to
   * content) added or replaced and every other path as `parent` has it, made
   * with an index of its own: the starter policy init proposes (#70).
   */
  commitFiles(
    parent: string,
    files: Readonly<Record<string, string>>,
    message: string,
  ): Promise<string>;
  /** Push exactly `sha` to `branch` on origin, replacing what is there. */
  push(branch: string, sha: string): Promise<void>;
  /** Push `sha` to the base as a fast-forward; false when the base moved on and `sha` is behind it. */
  fastForwardBase(sha: string): Promise<boolean>;
  /** Delete `branch` on origin, unless someone pushed to it since its tip was read. */
  deleteRemoteBranch(branch: string): Promise<void>;
  /**
   * Copy the whole clone to `to`, which must not exist, with clonefile(2):
   * the one way a run's clone is made. It takes no copier of a caller's,
   * which would be handed the clone's path.
   */
  copy(to: string): Promise<void>;
  /** Fetch the base the trusted clone holds into the run's clone at `to` as origin/<base>. */
  sendBase(to: string): Promise<void>;
}

/** Every operation, by name, for the transaction exclusive hands out. */
const OPERATIONS = [
  'fetchBase',
  'lastBase',
  'fetchCommit',
  'receive',
  'forget',
  'readFile',
  'hasFile',
  'listFiles',
  'changedFiles',
  'touchedFiles',
  'commits',
  'standing',
  'remoteTip',
  'commitFiles',
  'push',
  'fastForwardBase',
  'deleteRemoteBranch',
  'copy',
  'sendBase',
] as const satisfies readonly (keyof TrustedOperations)[];

/** True only while OPERATIONS names every operation, so none escapes the guard of a transaction. */
const EVERY_OPERATION_LISTED: [
  Exclude<keyof TrustedOperations, (typeof OPERATIONS)[number]>,
] extends [never]
  ? true
  : never = true;
void EVERY_OPERATION_LISTED;

/**
 * The trusted clone's git, with no lock: each method runs at once, and calls
 * the others directly. Only TrustedClone holds one, under the clone's lock.
 * Every command names its git dir, so one emptied makes it fail, never read
 * the project's clone above it, and the clone is made again from origin.
 */
class TrustedGit implements TrustedOperations {
  readonly #path: string;
  readonly #clonePath: string;
  readonly #baseBranch: string;
  readonly #place: GitPlace;
  readonly #timeoutMs: number | undefined;
  readonly #pushTo: PushTo;

  constructor({
    path,
    clonePath,
    baseBranch,
    timeoutMs,
    pushTo = ORIGIN_PUSH,
  }: Omit<TrustedCloneOptions, 'locks'>) {
    this.#path = path;
    this.#clonePath = clonePath;
    this.#baseBranch = baseBranch;
    this.#place = ownClone(path);
    this.#timeoutMs = timeoutMs;
    this.#pushTo = pushTo;
  }

  /** A git command in the trusted clone, tried again while a .lock file it needs is busy. */
  #git(...args: string[]): Promise<string> {
    return hostGit(this.#place, args, this.#options());
  }

  #options() {
    return this.#timeoutMs === undefined ? {} : { timeoutMs: this.#timeoutMs };
  }

  /** A push of `refspec` from the trusted clone, to where its pushes go (hostPush). */
  #push(options: readonly string[], refspec: string): Promise<void> {
    return hostPush(this.#place, this.#pushTo, options, refspec, this.#options());
  }

  /**
   * Fetch the base branch from origin and return the sha origin gave for it.
   * Once a day, it drops the agents' commits first (GC_EVERY_HOURS).
   */
  async fetchBase(): Promise<string> {
    // A fetch from origin works only in a clone that #make would find whole,
    // so the clone is checked after a failed fetch, not before every one,
    // which would cost a process on each tick (#29). A clone found not whole
    // is made again, and the fetch runs once more.
    try {
      return await this.#fetchBaseOnce();
    } catch (error) {
      if (!(await this.#makeAfter(error))) throw error;
      return this.#fetchBaseOnce();
    }
  }

  /**
   * #make, once `failure` made the clone suspect. When the check or the new
   * clone fails as well, the error says both, so the reason the fetch failed
   * is not lost.
   */
  async #makeAfter(failure: unknown): Promise<boolean> {
    try {
      return await this.#make();
    } catch (making) {
      throw new Error(
        `${messageOf(failure)}; the trusted clone could not then be checked or made again: ${messageOf(making)}`,
        { cause: making },
      );
    }
  }

  /** The gc when due, then the fetch of the base, whose tip is held whole from then on. */
  async #fetchBaseOnce(): Promise<string> {
    await this.#collectGarbage();
    const sha = fetchedBase(await this.#git(...baseFetchArgs(this.#baseBranch)), this.#baseBranch);
    await this.#holdRefTip(sha);
    return sha;
  }

  /**
   * Take the commit `sha` from a run's own clone at `from` (ADR 0006), unless
   * the trusted clone holds it already. With no `from`, a commit it lacks is
   * taken from nowhere: the project's clone never holds an agent's commit,
   * and is never read for one (jhancarlosmj/conductor#22). Throws when the
   * fetch fails or leaves it out, as when an object it needs was rewritten
   * in that clone.
   */
  async fetchCommit(sha: string, from?: string): Promise<void> {
    if (!SHA.test(sha)) throw new Error(`${JSON.stringify(sha)} is not a sha`);
    // A clone that holds the commit whole is whole enough to read it: the
    // check of the clone itself runs only when the commit is not there, which
    // a read under load cannot pay for on every call (#25).
    if (await this.#holds(sha)) return;
    if ((await this.#make()) && (await this.#holds(sha))) return;
    if (from === undefined) throw new NotInTrustedCloneError(sha);
    try {
      // Its upload-pack reads that clone, where a FIFO would hold it up.
      // A run's clone has no submodule: the host made it without any.
      await assertPlainGitDir(join(from, '.git'), 'run');
      await hostGit(this.#place, [...HOST_FETCH, from, sha], {
        ...this.#options(),
        config: COMMIT_FETCH_CONFIG,
      });
      if (!(await this.#holds(sha))) throw new Error('the fetch left it out');
    } catch (error) {
      throw new Error(`${sha} did not come intact from the run's clone: ${messageOf(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Take the commit `sha` of `ticket`'s agent from its run's clone at `from`,
   * every object checked against its hash, and keep it under the ticket's
   * own ref, so the daily gc keeps it until the ticket is forgotten.
   */
  async receive(ticket: number, sha: string, from: string): Promise<void> {
    const ref = ticketRef(ticket);
    await this.fetchCommit(sha, from);
    await this.#git('update-ref', ref, sha);
  }

  /** Let the commits of `ticket`'s agent go at the next gc: its ticket is closed. */
  async forget(ticket: number): Promise<void> {
    const ref = ticketRef(ticket);
    await this.#make();
    await this.#git('update-ref', '-d', ref).catch(() => undefined);
  }

  /**
   * The sha the trusted clone last fetched for the base, which only the
   * Conductor writes, or a new fetch's when it has none yet.
   */
  async lastBase(): Promise<string> {
    // No check of the clone first: only the host writes this ref. When git
    // cannot read it, fetchBase runs, and makes the clone again if needed (#29).
    const sha = await this.#git(
      'rev-parse',
      '--verify',
      '--quiet',
      `${this.#baseRef}^{commit}`,
    ).then(
      (out) => out.trim(),
      () => '',
    );
    if (!SHA.test(sha)) return this.fetchBase();
    await this.#holdRefTip(sha);
    return sha;
  }

  /** A file's content at `sha`. */
  async readFile(sha: string, path: string): Promise<string> {
    await this.fetchCommit(sha);
    return this.#git('show', `${sha}:${path}`);
  }

  /** Whether the commit `sha` holds a file at `path`. */
  async hasFile(sha: string, path: string): Promise<boolean> {
    await this.fetchCommit(sha);
    return this.#git('cat-file', '-e', `${sha}:${path}`).then(
      () => true,
      () => false,
    );
  }

  /** Every file the commit `sha` holds, with its mode. */
  async listFiles(sha: string): Promise<readonly TreeFile[]> {
    await this.fetchCommit(sha);
    return gitCommitTree((...args) => this.#git(...args)).files(sha);
  }

  /** The paths `sha` changes since it left `base`, renames as delete plus add. */
  async changedFiles(base: string, sha: string): Promise<string[]> {
    await this.fetchCommit(sha);
    const out = await this.#git('diff', '--name-only', '--no-renames', '-z', `${base}...${sha}`);
    return out.split('\0').filter(Boolean);
  }

  /**
   * The paths any commit on `sha` that `base` lacks changes, each once, a
   * merge's against each of its parents too (jhancarlosmj/conductor#4).
   */
  async touchedFiles(base: string, sha: string): Promise<string[]> {
    await this.fetchCommit(sha);
    const out = await this.#git(
      'log',
      '--format=',
      '--name-only',
      '--no-renames',
      '--diff-merges=separate',
      '-z',
      `${base}..${sha}`,
    );
    return [...new Set(out.split(/[\0\n]/).filter(Boolean))];
  }

  /** The commits on `sha` that `base` lacks, oldest first. */
  async commits(base: string, sha: string): Promise<CommitInfo[]> {
    await this.fetchCommit(sha);
    const format = ['%H', '%an <%ae>', '%cn <%ce>', '%B'].join('%x1f') + '%x1e';
    const out = await this.#git('log', '--reverse', `--format=${format}`, `${base}..${sha}`);
    return out
      .split(RECORD)
      .map((record) => record.replace(/^\n/, ''))
      .filter(Boolean)
      .map((record) => {
        const [commitSha = '', author = '', committer = '', message = ''] = record.split(FIELD);
        return { sha: commitSha, author, committer, message };
      });
  }

  /**
   * Where `sha` stands against `base`, or, with no `base`, against the base
   * fetched from origin now.
   */
  async standing(sha: string, base?: string): Promise<Standing> {
    const against = base ?? (await this.fetchBase());
    await this.fetchCommit(sha);
    const fork = (await this.#git('merge-base', against, sha)).trim();
    const place = fork === sha ? 'in-base' : fork === against ? 'on-top' : 'behind';
    return { place, base: against, fork };
  }

  /** The sha of `branch` on origin, or '' when origin has no such branch. */
  async remoteTip(branch: string): Promise<string> {
    const ref = `refs/heads/${branch}`;
    return (await this.#git('ls-remote', 'origin', ref)).split('\t')[0]?.trim() ?? '';
  }

  async commitFiles(
    parent: string,
    files: Readonly<Record<string, string>>,
    message: string,
  ): Promise<string> {
    await this.fetchCommit(parent);
    // An index of its own, outside the clone, so the clone's own is never touched.
    const dir = await mkdtemp(join(tmpdir(), 'conductor-index-'));
    try {
      const options = { ...this.#options(), env: { GIT_INDEX_FILE: join(dir, 'index') } };
      const git = (args: string[], input?: string) =>
        hostGit(this.#place, args, input === undefined ? options : { ...options, input });
      await git(['read-tree', parent]);
      for (const [path, content] of Object.entries(files)) {
        const blob = (await git(['hash-object', '-w', '--stdin'], content)).trim();
        await git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
      }
      const tree = (await git(['write-tree'])).trim();
      return (await git(['commit-tree', tree, '-p', parent, '-F', '-'], message)).trim();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Push exactly `sha` to `branch` on origin, replacing what is there: the
   * branch is the ticket's own, and a relaunch may have rewritten it. What
   * it pushes is the sha it read, with the objects it checked.
   */
  async push(branch: string, sha: string): Promise<void> {
    await this.fetchCommit(sha);
    // The lease is the sha origin holds right now, so a push from anyone else
    // between the two commands is never overwritten.
    const ref = `refs/heads/${branch}`;
    const remote = await this.remoteTip(branch);
    await this.#push([`--force-with-lease=${ref}:${remote}`], `${sha}:${ref}`);
  }

  /**
   * Push `sha` to the base branch on origin as a fast-forward, which merges
   * it (ADR 0002). False when git refused it because the base moved on and
   * `sha` stands behind it; any other failure throws, a base that already
   * holds `sha` and moved past it among them.
   */
  async fastForwardBase(sha: string): Promise<boolean> {
    // No force: git itself refuses anything but a fast-forward, so the base
    // holds exactly `sha` or nothing changes.
    await this.fetchCommit(sha);
    try {
      await this.#push([], `${sha}:refs/heads/${this.#baseBranch}`);
      return true;
    } catch (error) {
      // A base that already holds `sha` refuses it too, but it did not move on from under it.
      const standing = await this.standing(sha).catch(() => null);
      if (standing?.place === 'behind') return false;
      throw error;
    }
  }

  /** Delete `branch` on origin, unless someone pushed to it since its tip was read. */
  async deleteRemoteBranch(branch: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const remote = await this.remoteTip(branch);
    if (!remote) return;
    await this.#push([`--force-with-lease=${ref}:${remote}`], `:${ref}`);
  }

  /**
   * Copy the whole clone to `to`, which must not exist, with clonefile(2):
   * the one way a run's clone is made (site-copies.ts). The clone's path goes
   * to no routine but its own, so a copier a caller passes, which a tx would
   * forward too, is refused. Nothing writes the copy's source while it is made.
   */
  async copy(to: string, ...copier: never[]): Promise<void> {
    if (copier.length) throw new Error("the trusted clone's copy takes no copier");
    await cloneFolder(this.#path, to);
  }

  /**
   * Fetch the base the trusted clone holds into the run's clone at `to` as
   * origin/<base>: a write in a git dir a sandbox wrote, walked first
   * (host-git.ts), whose fetch writes only what is read-only to every
   * sandbox (sandbox-git.ts).
   */
  async sendBase(to: string): Promise<void> {
    const ref = this.#baseRef;
    await hostGit(runClone(to), [...HOST_FETCH, this.#path, `+${ref}:${ref}`], this.#options());
  }

  /**
   * The base as the clone last fetched it, or null when it has none: it
   * fetches nothing and makes no clone, so the dry run can read it.
   */
  async readBase(): Promise<string | null> {
    if (!existsSync(this.#place.gitDir)) return null;
    const sha = await this.#git('rev-parse', '--verify', '--quiet', `${this.#baseRef}^{commit}`)
      .then((out) => out.trim())
      .catch((error: unknown) => {
        if (error instanceof GitFailedError) return '';
        throw error;
      });
    return SHA.test(sha) ? sha : null;
  }

  /**
   * Whether the commit `sha` of the run's clone at `from` holds a change the
   * base `base` lacks, as `git cherry` finds it: a commit merged or rebased
   * onto the base has its patch there. `git cherry` leaves merge commits out,
   * and one can hold work of its own, such as a conflict resolved, so a merge
   * commit the base does not hold counts as off it. It runs in that clone, walked first
   * (host-git.ts), and reads the base from this clone's objects through
   * GIT_ALTERNATE_OBJECT_DIRECTORIES, for that one command, so it writes
   * nothing in either clone and the run's clone needs no fetch of the base.
   */
  async offBase(from: string, base: string, sha: string): Promise<boolean> {
    for (const commit of [base, sha]) {
      if (!SHA.test(commit)) throw new Error(`${JSON.stringify(commit)} is not a sha`);
    }
    const git = (...args: string[]) =>
      hostGit(runClone(from), args, {
        ...this.#options(),
        env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(this.#place.gitDir, 'objects') },
      });
    if ((await git('rev-list', '--merges', '--max-count=1', sha, `^${base}`)).trim()) return true;
    return (await git('cherry', base, sha)).split('\n').some((line) => line.startsWith('+'));
  }

  /** The command a person runs on the host to export the commit `sha` to its standard output. */
  exportCommand(sha: string): string {
    if (!SHA.test(sha)) throw new Error(`${JSON.stringify(sha)} is not a sha`);
    return `GIT_NO_REPLACE_OBJECTS=1 ${shellCommand(['git', '-C', this.#path, 'archive', sha])}`;
  }

  /**
   * The command a person runs on the host to read the change `sha` makes on
   * top of `base` (jhancarlosmj/conductor#31).
   */
  diffCommand(base: string, sha: string): string {
    for (const commit of [base, sha]) {
      if (!SHA.test(commit)) throw new Error(`${JSON.stringify(commit)} is not a sha`);
    }
    return `GIT_NO_REPLACE_OBJECTS=1 ${shellCommand(['git', '-C', this.#path, 'diff', `${base}...${sha}`])}`;
  }

  /**
   * The command a person runs on the host to push `sha` to `branch` on
   * origin, so the change can be reviewed there (jhancarlosmj/conductor#31).
   * With no force, it never overwrites a branch someone pushed.
   */
  pushCommand(branch: string, sha: string): string {
    if (!SHA.test(sha)) throw new Error(`${JSON.stringify(sha)} is not a sha`);
    // The command is for a person to run: a branch git would read as an option, or not as a branch, never reaches it.
    if (!BRANCH.test(branch)) throw new Error(`${JSON.stringify(branch)} is not a branch name`);
    return `GIT_NO_REPLACE_OBJECTS=1 ${shellCommand(['git', '-C', this.#path, 'push', 'origin', `${sha}:refs/heads/${branch}`])}`;
  }

  /** The ref the trusted clone keeps origin's base under. */
  get #baseRef(): string {
    return `refs/remotes/origin/${this.#baseBranch}`;
  }

  /**
   * The commits #holds found whole, with the base's tip as each fetch or
   * read of it left it (#holdRefTip), and the objects they were found in: the
   * clone's objects folder, by device and inode, and the time of its gc
   * stamp. Nothing but the gc and a clone made again drops an object here,
   * since no sandbox mounts the clone, and the gc moves the stamp before it
   * drops anything, so a commit found whole stays so while both are the same,
   * in every process, and is not walked again on every read (#25).
   */
  readonly #held = new Set<string>();
  #heldObjects = '';

  /**
   * Whether the trusted clone holds the commit `sha` with every object it
   * reaches: a fetch that failed late may have kept the commit and not all of
   * them. Only what no ref reaches is walked, the agent's own objects, and
   * only the first time while the clone's objects stay the same.
   */
  async #holds(sha: string): Promise<boolean> {
    const held = await this.#heldNow();
    if (held?.has(sha)) return true;
    const whole = await this.#git(
      'rev-list',
      '--objects',
      '--quiet',
      `${sha}^{commit}`,
      '--not',
      '--all',
    ).then(
      () => true,
      () => false,
    );
    if (whole) held?.add(sha);
    return whole;
  }

  /**
   * Hold whole `sha`, the tip of origin/<base> as the host just fetched or
   * read it: #holds walks only what no ref reaches, so for a ref's tip its
   * walk finds nothing to walk, and the read that follows needs no process
   * for it (#29).
   */
  async #holdRefTip(sha: string): Promise<void> {
    (await this.#heldNow())?.add(sha);
  }

  /**
   * The commits found whole in the clone's objects as they are now, or null
   * when it has none: forgotten whenever the objects folder or the gc stamp
   * changed since they were found.
   */
  async #heldNow(): Promise<Set<string> | null> {
    const objects = await this.#objectsIdentity();
    if (objects !== this.#heldObjects) {
      this.#held.clear();
      this.#heldObjects = objects;
    }
    return objects ? this.#held : null;
  }

  /** The objects folder's device and inode with the last gc's time, or '' when there is none. */
  async #objectsIdentity(): Promise<string> {
    const objects = await stat(join(this.#place.gitDir, 'objects')).catch(() => null);
    if (!objects?.isDirectory()) return '';
    const gc = await stat(this.#gcStamp).catch(() => null);
    return `${objects.dev}:${objects.ino}:${gc?.mtimeMs ?? 'never'}`;
  }

  /**
   * Clone origin the first time, and again whenever the clone is not whole:
   * git finds no repository in its git dir, or it has no origin. What is left
   * of it is removed first. True when it cloned origin again.
   */
  async #make(): Promise<boolean> {
    if (await this.#whole()) return false;
    this.#held.clear();
    if (existsSync(this.#path)) await removeFolder(this.#path);
    await cloneOrigin({ clonePath: this.#clonePath, path: this.#path });
    return true;
  }

  /**
   * Whether git reads a repository with an origin in the clone's own git dir.
   * Only git saying no counts as not whole: a check that could not run or was
   * stopped for taking too long, as on a loaded machine, throws, so that it
   * never removes a clone that may be whole (#29).
   */
  #whole(): Promise<boolean> {
    if (!existsSync(this.#place.gitDir)) return Promise.resolve(false);
    return this.#git('remote', 'get-url', 'origin').then(
      (url) => url.trim() !== '',
      (error: unknown) => {
        if (error instanceof GitFailedError) return false;
        throw error;
      },
    );
  }

  /** The file whose time says when the trusted clone last ran gc. */
  get #gcStamp() {
    return join(this.#place.gitDir, 'conductor-gc');
  }

  /**
   * Drop every object no ref reaches, once GC_EVERY_HOURS have passed since
   * the last time: automatic gc is off, and the agents' commits have no ref.
   * Only fetchBase runs it, so no read needs the clone's lock meanwhile.
   */
  async #collectGarbage(): Promise<void> {
    const last = await stat(this.#gcStamp).then(
      (found) => found.mtimeMs,
      () => null,
    );
    if (last === null) {
      await writeFile(this.#gcStamp, '');
      return;
    }
    if (Date.now() - last < GC_EVERY_HOURS * 3_600_000) return;
    // The stamp moves back a millisecond before anything is dropped: its time
    // changes, so every process lets go of the commits it found whole even if
    // the gc stops halfway, and the gc stays due (#25).
    const before = new Date(last - 1);
    await utimes(this.#gcStamp, before, before);
    // Not git gc, whose own worktree prune would follow a link (host-git.ts).
    await this.#git('repack', '-a', '-d', '--quiet');
    await this.#git('prune', '--expire=now');
    const now = new Date();
    await utimes(this.#gcStamp, now, now);
  }
}

/**
 * The Conductor's own clone of origin, which keeps its own lock: each
 * operation holds the clone's lock once, for all it does, so no fetch writes
 * the clone midway through another's read, and no caller takes that lock
 * itself (jhancarlosmj/conductor#14). Locks are not reentrant, so an
 * operation of several steps goes through `exclusive`, never through these
 * methods from inside one another.
 */
export class TrustedClone implements TrustedOperations {
  readonly #git: TrustedGit;
  readonly #locks: Locks;

  constructor({ locks, ...options }: TrustedCloneOptions) {
    this.#git = new TrustedGit(options);
    this.#locks = locks;
  }

  /** `step` on the clone's git, holding the clone's lock for all of it. */
  #locked<T>(step: (git: TrustedGit) => Promise<T>): Promise<T> {
    return this.#locks.hold(CLONE_LOCK, () => step(this.#git));
  }

  /**
   * Run `use` holding the clone's lock once, with `tx`, which does what this
   * clone does without asking for the lock again: for the work of several
   * steps that nothing may come between, such as reading the base, taking a
   * commit and copying the clone. `tx` refuses every use once `use` has
   * ended. A step of `tx` that `use` did not await, still running as `use`
   * ends, keeps the lock until it ends too, and then `exclusive` throws: no
   * step ever runs outside the lock. Never call this clone's own methods
   * from inside `use`: the lock is not reentrant, and they would wait for
   * ever.
   */
  exclusive<T>(use: (tx: TrustedOperations) => Promise<T>): Promise<T> {
    return this.#locked(async (git) => {
      let open = true;
      const running = new Set<Promise<unknown>>();
      const step =
        (name: (typeof OPERATIONS)[number]) =>
        (...args: unknown[]): Promise<unknown> => {
          if (!open) {
            return Promise.reject(
              new Error(`the trusted clone's ${name} was used after its exclusive ended`),
            );
          }
          const run = (git[name] as (...a: unknown[]) => Promise<unknown>).apply(git, args);
          running.add(run);
          const forget = () => running.delete(run);
          run.then(forget, forget);
          return run;
        };
      const tx = Object.fromEntries(
        OPERATIONS.map((name) => [name, step(name)]),
      ) as unknown as TrustedOperations;
      let outcome: { readonly value: T } | { readonly error: unknown };
      try {
        outcome = { value: await use(tx) };
      } catch (error) {
        outcome = { error };
      }
      open = false;
      const stray = [...running];
      await Promise.allSettled(stray);
      if ('error' in outcome) throw outcome.error;
      if (stray.length) {
        const steps = stray.length === 1 ? '1 step' : `${stray.length} steps`;
        throw new Error(
          `${steps} of an exclusive of the trusted clone ${stray.length === 1 ? 'was' : 'were'} not awaited`,
        );
      }
      return outcome.value;
    });
  }

  fetchBase(): Promise<string> {
    return this.#locked((git) => git.fetchBase());
  }

  lastBase(): Promise<string> {
    return this.#locked((git) => git.lastBase());
  }

  fetchCommit(sha: string, from?: string): Promise<void> {
    return this.#locked((git) => git.fetchCommit(sha, from));
  }

  receive(ticket: number, sha: string, from: string): Promise<void> {
    return this.#locked((git) => git.receive(ticket, sha, from));
  }

  forget(ticket: number): Promise<void> {
    return this.#locked((git) => git.forget(ticket));
  }

  readFile(sha: string, path: string): Promise<string> {
    return this.#locked((git) => git.readFile(sha, path));
  }

  hasFile(sha: string, path: string): Promise<boolean> {
    return this.#locked((git) => git.hasFile(sha, path));
  }

  listFiles(sha: string): Promise<readonly TreeFile[]> {
    return this.#locked((git) => git.listFiles(sha));
  }

  changedFiles(base: string, sha: string): Promise<string[]> {
    return this.#locked((git) => git.changedFiles(base, sha));
  }

  touchedFiles(base: string, sha: string): Promise<string[]> {
    return this.#locked((git) => git.touchedFiles(base, sha));
  }

  commits(base: string, sha: string): Promise<CommitInfo[]> {
    return this.#locked((git) => git.commits(base, sha));
  }

  standing(sha: string, base?: string): Promise<Standing> {
    return this.#locked((git) => git.standing(sha, base));
  }

  remoteTip(branch: string): Promise<string> {
    return this.#locked((git) => git.remoteTip(branch));
  }

  commitFiles(
    parent: string,
    files: Readonly<Record<string, string>>,
    message: string,
  ): Promise<string> {
    return this.#locked((git) => git.commitFiles(parent, files, message));
  }

  push(branch: string, sha: string): Promise<void> {
    return this.#locked((git) => git.push(branch, sha));
  }

  fastForwardBase(sha: string): Promise<boolean> {
    return this.#locked((git) => git.fastForwardBase(sha));
  }

  deleteRemoteBranch(branch: string): Promise<void> {
    return this.#locked((git) => git.deleteRemoteBranch(branch));
  }

  copy(to: string, ...copier: never[]): Promise<void> {
    return this.#locked((git) => git.copy(to, ...copier));
  }

  sendBase(to: string): Promise<void> {
    return this.#locked((git) => git.sendBase(to));
  }

  /**
   * The base as the clone last fetched it, or null when it has none. It takes
   * no lock, as the dry run takes none: only the host writes that ref, and
   * only fetchBase drops objects (#collectGarbage).
   */
  readBase(): Promise<string | null> {
    return this.#git.readBase();
  }

  /**
   * Whether the commit `sha` of the run's clone at `from` holds a change the
   * base `base` lacks (`git cherry`), read with this clone's objects beside
   * that clone's own. It writes nothing and takes no lock: a gc that drops an
   * object meanwhile makes it throw, never answer wrong.
   */
  offBase(from: string, base: string, sha: string): Promise<boolean> {
    return this.#git.offBase(from, base, sha);
  }

  /**
   * The command a person runs on the host to export the commit `sha` to its
   * standard output. It runs nothing, so it takes no lock.
   */
  exportCommand(sha: string): string {
    return this.#git.exportCommand(sha);
  }

  /** The command a person runs on the host to read the change `sha` makes on `base`. It runs nothing. */
  diffCommand(base: string, sha: string): string {
    return this.#git.diffCommand(base, sha);
  }

  /** The command a person runs on the host to push `sha` to `branch` on origin. It runs nothing. */
  pushCommand(branch: string, sha: string): string {
    return this.#git.pushCommand(branch, sha);
  }
}

/**
 * Whether the project's trusted clone is there, that is, whether its git dir
 * exists. It runs no git and takes no lock, so the doctor can look without
 * touching the clone (jhancarlosmj/conductor#49). A clone that is missing is
 * made by the first fetch of a tick.
 */
export const hasTrustedClone = ({ clonePath }: Pick<ProjectConfig, 'clonePath'>): boolean =>
  existsSync(ownClone(trustedCloneDir(clonePath)).gitDir);

/** The project's trusted clone, under its clone's .sandcastle. */
export const trustedClone = (
  { clonePath, baseBranch }: Pick<ProjectConfig, 'clonePath' | 'baseBranch'>,
  locks: Locks,
  pushTo?: PushTo,
): TrustedClone =>
  new TrustedClone({
    path: trustedCloneDir(clonePath),
    clonePath,
    baseBranch,
    locks,
    ...(pushTo ? { pushTo } : {}),
  });

/**
 * What the commits hold, read from the trusted clone, each commit received
 * first from its ticket's own clone with every object checked against its
 * hash: never what an agent left in its clone's checkout, nor an object it
 * rewrote (jhancarlosmj/conductor#4).
 */
export const trustedCommitTree = (trusted: TrustedClone): CommitTree => ({
  files: (sha) => trusted.listFiles(sha),
  read: (sha, path) => trusted.readFile(sha, path),
});
