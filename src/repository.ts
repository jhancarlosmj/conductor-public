// The trusted clone, as the Conductor reads and pushes it, and the clones
// the agents work in. An agent can move the refs and rewrite the objects of
// its own clone, so everything the Conductor reads comes from the trusted
// clone (ADR 0005): the base, fetched from origin and read by the sha the
// fetch itself reports, and the agent's commit, taken from the agent's own
// clone (ADR 0006) with each object checked against its hash. An agent's
// branch is trusted only when its tip in that clone is the sha the journal
// recorded. Whether a commit sits on top of the base is the trusted clone's to
// say, and a merge is a fast-forward push of the reviewed sha to the base
// (ADR 0002) from the trusted clone, which no sandbox mounts. No
// branch of a ticket is read in the project's clone (jhancarlosmj/conductor#18).
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CommitInfo } from './attribution.ts';
import type { ProjectConfig } from './config.ts';
import { removeFolder } from './folder-copies.ts';
import { runCloneDir, runDir, walksDir } from './host-files.ts';
import { GitFailedError, hostGit, runClone, type PushTo } from './host-git.ts';
import type { Locks } from './lock.ts';
import { trustedClone, type Standing, type TrustedClone } from './trusted-clone.ts';

export type { Standing } from './trusted-clone.ts';

/**
 * Every read is of the trusted clone. An agent's commit reaches it only
 * through `receive`, from the ticket's own clone, each object checked against
 * its hash; a read of a `sha` it does not hold throws, and the project's clone
 * is never read for it (jhancarlosmj/conductor#22). `base` is always a sha
 * `fetchBase` gave.
 */
export interface Repository {
  /** Fetch the base branch from origin and return the sha it points to there. */
  fetchBase(): Promise<string>;
  /** A file's content at `sha`. */
  readFile(sha: string, path: string): Promise<string>;
  /** Whether the commit `sha` holds a file at `path`. */
  hasFile(sha: string, path: string): Promise<boolean>;
  /** The paths `sha` changes since it left `base`, renames as delete plus add. */
  changedFiles(base: string, sha: string): Promise<string[]>;
  /**
   * The paths any commit on `sha` that `base` lacks changes, each once, a
   * merge's against each of its parents too: what a push of `sha` sends,
   * though a later commit took it out again (jhancarlosmj/conductor#4).
   */
  touchedFiles(base: string, sha: string): Promise<string[]>;
  /** The commits on `sha` that `base` lacks, oldest first. */
  commits(base: string, sha: string): Promise<CommitInfo[]>;
  /**
   * Where `sha` stands against `base`, or, with no `base`, against the base
   * fetched from origin now.
   */
  standing(sha: string, base?: string): Promise<Standing>;
  /**
   * The branch's sha in `ticket`'s own clone (ADR 0006); null when the clone
   * or the branch does not exist. The project's clone is never read for it.
   */
  branchTip(ticket: number, branch: string): Promise<string | null>;
  /**
   * Take `sha` of `ticket`'s agent from its own clone into the trusted clone,
   * every object checked against its hash, and keep it there until the
   * ticket is closed. Throws when the ticket has no clone of its own, as the
   * project's clone is never read for it, or when it does not come intact.
   */
  receive(ticket: number, sha: string): Promise<void>;
  /**
   * Push exactly `sha` to `branch` on origin, replacing what is there: the
   * branch is the ticket's own, and a relaunch may have rewritten it.
   */
  push(branch: string, sha: string): Promise<void>;
  /**
   * Push `sha` to the base branch on origin as a fast-forward, which merges
   * it (ADR 0002). False when git refused it because the base moved on and
   * `sha` stands behind it; any other failure throws, a base that already
   * holds `sha` and moved past it among them.
   */
  fastForwardBase(sha: string): Promise<boolean>;
  /**
   * Remove what a closed ticket leaves: its own clone, the commit the trusted
   * clone kept for it, the results of its walks of the screens and its branch
   * on origin. Nothing of the project's clone: no git command runs there.
   */
  removeTicket(ticket: number, branch: string): Promise<void>;
  /**
   * The command a person runs on the host to export the commit `sha` from the
   * trusted clone to its standard output, for the safe install of the git
   * hooks (ADR 0004). It runs nothing.
   */
  exportCommand(sha: string): string;
  /**
   * The command a person runs on the host to read the change `sha` makes on
   * top of `base` in the trusted clone. It runs nothing.
   */
  diffCommand(base: string, sha: string): string;
  /**
   * The command a person runs on the host to push `sha` from the trusted
   * clone to `branch` on origin, such as a change only a person may merge
   * (jhancarlosmj/conductor#31). It runs nothing.
   */
  pushCommand(branch: string, sha: string): string;
}

export interface GitRepositoryOptions extends Pick<ProjectConfig, 'clonePath' | 'baseBranch'> {
  /** The trusted clone; by default the one under the project's clone's .sandcastle. */
  readonly trusted?: TrustedClone;
  /** The locks every tick of the project shares, for the trusted clone's own. */
  readonly locks: Locks;
  /** Where the trusted clone's pushes go: as the Conductor's GitHub App in a tick (ADR 0019). */
  readonly pushTo?: PushTo;
}

export class GitRepository implements Repository {
  private readonly clonePath: string;
  private readonly trusted: TrustedClone;

  constructor({ clonePath, baseBranch, trusted, locks, pushTo }: GitRepositoryOptions) {
    this.clonePath = clonePath;
    this.trusted = trusted ?? trustedClone({ clonePath, baseBranch }, locks, pushTo);
  }

  fetchBase(): Promise<string> {
    return this.trusted.fetchBase();
  }

  exportCommand(sha: string): string {
    return this.trusted.exportCommand(sha);
  }

  diffCommand(base: string, sha: string): string {
    return this.trusted.diffCommand(base, sha);
  }

  pushCommand(branch: string, sha: string): string {
    return this.trusted.pushCommand(branch, sha);
  }

  readFile(sha: string, path: string): Promise<string> {
    return this.trusted.readFile(sha, path);
  }

  hasFile(sha: string, path: string): Promise<boolean> {
    return this.trusted.hasFile(sha, path);
  }

  changedFiles(base: string, sha: string): Promise<string[]> {
    return this.trusted.changedFiles(base, sha);
  }

  touchedFiles(base: string, sha: string): Promise<string[]> {
    return this.trusted.touchedFiles(base, sha);
  }

  commits(base: string, sha: string): Promise<CommitInfo[]> {
    return this.trusted.commits(base, sha);
  }

  standing(sha: string, base?: string): Promise<Standing> {
    return this.trusted.standing(sha, base);
  }

  async branchTip(ticket: number, branch: string): Promise<string | null> {
    const own = runCloneDir(this.clonePath, ticket);
    if (!(await lstat(own).catch(() => null))) return null;
    try {
      return (
        await hostGit(runClone(own), [
          'rev-parse',
          '--verify',
          '--quiet',
          `refs/heads/${branch}^{commit}`,
        ])
      ).trim();
    } catch (error) {
      // Only git's own no says there is no branch: a clone git may not run
      // in, or a command that did not run, is no answer.
      if (error instanceof GitFailedError) return null;
      throw error;
    }
  }

  async receive(ticket: number, sha: string): Promise<void> {
    const own = runCloneDir(this.clonePath, ticket);
    if (!(await lstat(own).catch(() => null))) {
      throw new Error(
        `ticket ${ticket} has no clone of its own at ${own}, and its commit ${sha} is taken from nowhere else`,
      );
    }
    await this.trusted.receive(ticket, sha, own);
  }

  push(branch: string, sha: string): Promise<void> {
    // From the trusted clone, which no sandbox mounts (ADR 0006).
    return this.trusted.push(branch, sha);
  }

  fastForwardBase(sha: string): Promise<boolean> {
    return this.trusted.fastForwardBase(sha);
  }

  /**
   * What the trusted clone does takes its own lock. Since ADR 0006 no run
   * makes a worktree or a branch in the project's clone (jhancarlosmj/conductor#11),
   * so nothing of a ticket is left there to remove (jhancarlosmj/conductor#15).
   */
  async removeTicket(ticket: number, branch: string): Promise<void> {
    await removeTicketFiles(this.clonePath, this.trusted, ticket);
    await this.trusted.deleteRemoteBranch(branch);
  }
}

/**
 * Remove what a ticket leaves on the host: its own clone, with whatever its
 * agent did to it (ADR 0006), the commit the trusted clone kept for it, and
 * the results of its walks of the screens (ADR 0008), never through a link.
 * Its journal stays, and nothing on origin is touched: the closing deletes
 * the branch itself, and the cleanup of a ticket a person closed leaves it
 * to that person (closed-clones.ts).
 */
export const removeTicketFiles = async (
  clonePath: string,
  trusted: Pick<TrustedClone, 'forget'>,
  ticket: number,
): Promise<void> => {
  const folder = runDir(clonePath, ticket);
  const found = await lstat(folder).catch(() => null);
  if (found?.isDirectory()) await removeFolder(folder);
  await trusted.forget(ticket);

  const walks = join(walksDir(clonePath), String(ticket));
  const walksFound = await lstat(walks).catch(() => null);
  if (walksFound && !walksFound.isDirectory()) {
    throw new Error(`${walks} is not a folder the Conductor made`);
  }
  if (walksFound) await removeFolder(walks);
};
