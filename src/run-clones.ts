// A clone of its own for each run (ADR 0006, jhancarlosmj/conductor#7). Every
// agent used to work in a worktree of the project's clone, so every sandbox
// could write the one .git that the host, Sandcastle and every other run
// share, and each way through it found in a review was closed one at a time.
// Now each ticket's agent works in a clone of its own, a clonefile(2) copy of
// the trusted clone that no sandbox has touched, set up by the host before any
// sandbox sees it as every run's clone is (copyTrustedClone, site-copies.ts), and
// kept under .sandcastle/runs/<ticket> until the ticket
// is closed, so a resume finds the agent's work as it left it. What an agent
// plants in its clone's .git reaches only its own run: the host runs no
// worktree command there, and reads its commits only through the trusted
// clone's hashing fetch. Between runs the clone stays where no sandbox may
// write, and moves to the one path its agent's sandbox may write only while
// that sandbox runs: a process the agent left running keeps its sandbox's
// rights, which Seatbelt grants by path, so it reaches nothing of the clone
// while the host works on it (the adversarial review of #7).
import { lstat, mkdir, readdir, rename } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { removeFolder, unpinFolder } from './folder-copies.ts';
import { runCloneDir, runDir, runExposedDir } from './host-files.ts';
import { GitFailedError, hostGit, runClone } from './host-git.ts';
import { addHooksAndToken, copyTrustedClone } from './site-copies.ts';
import type { TrustedClone, TrustedOperations } from './trusted-clone.ts';

/** How many times withdraw undoes what pins an exposed clone in place before it gives up. */
const WITHDRAW_ATTEMPTS = 10;

export interface RunClonesOptions {
  /** The project's clone: its hooks and its token. No branch of a ticket is read there. */
  readonly clonePath: string;
  /** The branch on origin the base comes from. */
  readonly baseBranch: string;
}

/** The agents' own clones, one per ticket, under the project's clone's .sandcastle/runs. */
export class RunClones {
  private readonly clonePath: string;
  private readonly baseBranch: string;

  constructor({ clonePath, baseBranch }: RunClonesOptions) {
    this.clonePath = clonePath;
    this.baseBranch = baseBranch;
  }

  /**
   * `ticket`'s clone, ready for a run of its agent on `branch`: made the
   * first time, kept as the agent left it after that, with origin/<base> at
   * `base`, the sha the trusted clone just fetched, in the exclusive of the
   * trusted clone `tx` belongs to, as every step that copies it or sends its
   * base is.
   */
  async open(ticket: number, branch: string, base: string, tx: TrustedOperations): Promise<string> {
    const path = runCloneDir(this.clonePath, ticket);
    // A tick that died while its agent ran left the clone where it ran.
    await this.withdraw(ticket);
    if (await lstat(path).catch(() => null)) {
      await this.bringBase(path, base, tx);
      await addHooksAndToken(this.clonePath, path, 'agent');
      return path;
    }
    await this.make(ticket, path, branch, base, tx);
    return path;
  }

  /**
   * Have the trusted clone send its base into the kept clone as
   * origin/<base>, which the agent rebases onto: the one write of the host
   * there (TrustedClone.sendBase), checked to be `base` after.
   */
  private async bringBase(path: string, base: string, tx: TrustedOperations): Promise<void> {
    const ref = `refs/remotes/origin/${this.baseBranch}`;
    await tx.sendBase(path);
    const now = (
      await hostGit(runClone(path), ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    ).trim();
    if (now !== base) throw new Error(`${path} has ${ref} at ${now}, not at the base ${base}`);
  }

  /**
   * Make `ticket`'s clone in a folder beside it, then rename it into place,
   * so a tick that dies midway leaves no half a clone. Its branch starts at
   * `base`, whatever branch the project's clone has (jhancarlosmj/conductor#18).
   */
  private async make(
    ticket: number,
    path: string,
    branch: string,
    base: string,
    tx: TrustedOperations,
  ): Promise<void> {
    const folder = runDir(this.clonePath, ticket);
    await mkdir(folder, { recursive: true });
    for (const name of await readdir(folder)) {
      if (name.startsWith('clone.new-')) await removeFolder(join(folder, name));
    }
    const made = `${path}.new-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await copyTrustedClone(tx, this.clonePath, made, branch, base, 'agent');
      await rename(made, path);
    } finally {
      if (await lstat(made).catch(() => null)) await removeFolder(made);
    }
  }

  /**
   * Move `ticket`'s clone to the one path its agent's sandbox may write, and
   * give that path; withdraw moves it back as the run ends, whatever happens
   * (run-site.ts). Nothing of the host but the sandbox's own setup touches
   * it there.
   */
  async expose(ticket: number): Promise<string> {
    const exposed = runExposedDir(this.clonePath, ticket);
    await rename(await this.kept(ticket), exposed);
    return exposed;
  }

  /** Where `ticket`'s clone is while its agent's sandbox runs. */
  exposedPath(ticket: number): string {
    return runExposedDir(this.clonePath, ticket);
  }

  /** `ticket`'s clone where it stays between runs, which must be a folder there. */
  private async kept(ticket: number): Promise<string> {
    const path = runCloneDir(this.clonePath, ticket);
    if (!(await lstat(path).catch(() => null))?.isDirectory()) {
      throw new Error(`${path} is not a clone the Conductor made`);
    }
    return path;
  }

  /** Move `ticket`'s clone back from where its sandbox ran, if it is there. */
  async withdraw(ticket: number): Promise<void> {
    const exposed = runExposedDir(this.clonePath, ticket);
    const found = await lstat(exposed).catch(() => null);
    if (!found) return;
    const path = runCloneDir(this.clonePath, ticket);
    if (!found.isDirectory() || (await lstat(path).catch(() => null))) {
      throw new Error(`${exposed} is not a clone the Conductor moved there`);
    }
    // Its agent may have flagged or listed the folder so that it will not
    // move, to keep it where a process it left behind may still write; such
    // a process may do it again between the two steps, so they are retried.
    for (let attempt = 1; ; attempt++) {
      await unpinFolder(exposed);
      try {
        await rename(exposed, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= WITHDRAW_ATTEMPTS || (code !== 'EPERM' && code !== 'EACCES')) throw error;
      }
    }
  }

  /** Remove `ticket`'s clone, with whatever its agent did to it: its ticket is closed. */
  async remove(ticket: number): Promise<void> {
    const folder = runDir(this.clonePath, ticket);
    const found = await lstat(folder).catch(() => null);
    if (!found) return;
    if (!found.isDirectory()) throw new Error(`${folder} is not a folder the Conductor made`);
    await removeFolder(folder);
  }
}

/** An agent's clone, opened for one run. */
export interface AgentClone {
  /** The clone, whose own checkout the agent works on. */
  readonly path: string;
  /** The sha origin gave for the base as the clone was opened. */
  readonly base: string;
  /**
   * The ticket's branch's sha as the run starts, the base when it has none
   * yet, taken into the trusted clone: what the ignored files are judged at.
   */
  readonly tip: string;
  /** What HEAD was as the run started, on the branch or not: the commits are counted from there. */
  readonly start: string;
  /** Where the clone is while its agent's sandbox runs: the run's `cwd`, and its sandbox's mounts. */
  readonly sandboxPath: string;
  /**
   * Move the clone to `sandboxPath`, and give what moves it back, which the
   * caller runs as the run ends, whatever happens: the host's work on the
   * clone, before and after, is done where no sandbox may write.
   */
  expose(): Promise<() => Promise<void>>;
  /**
   * The commits on the ticket's branch since the run started, oldest first,
   * as the clone gives them: the agent's to say, and read only through the
   * trusted clone once it has taken them.
   */
  commits(): Promise<string[]>;
}

/** What opens an agent's clone for a run. */
export interface AgentClones {
  open(ticket: number, branch: string): Promise<AgentClone>;
}

export interface ProjectAgentClonesOptions {
  readonly trusted: TrustedClone;
  readonly clones: RunClones;
}

/** The project's agents' clones, each opened at the base origin has now. */
export class ProjectAgentClones implements AgentClones {
  private readonly trusted: TrustedClone;
  private readonly clones: RunClones;

  constructor({ trusted, clones }: ProjectAgentClonesOptions) {
    this.trusted = trusted;
    this.clones = clones;
  }

  /**
   * In one exclusive of the trusted clone, which holds its lock once: fetch
   * the base from origin, open the ticket's clone at it, and take the
   * branch's tip into the trusted clone. The lock is never held while the
   * agent runs.
   */
  open(ticket: number, branch: string): Promise<AgentClone> {
    return this.trusted.exclusive(async (tx) => {
      const base = await tx.fetchBase();
      const path = await this.clones.open(ticket, branch, base, tx);
      // Only git's own no says there is no branch: a clone git may not run
      // in, or a command that did not run, is no answer.
      const git = (...args: string[]) =>
        hostGit(runClone(path), args).catch((error: unknown) => {
          if (error instanceof GitFailedError) return '';
          throw error;
        });
      const read = async (ref: string) =>
        (await git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)).trim();
      const tip = (await read(`refs/heads/${branch}`)) || base;
      await tx.receive(ticket, tip, path);
      const start = (await read('HEAD')) || tip;
      const commits = async () => {
        const out = await git('rev-list', '--reverse', `${start}..refs/heads/${branch}`);
        return out.split('\n').filter(Boolean);
      };
      return {
        path,
        base,
        tip,
        start,
        commits,
        sandboxPath: this.clones.exposedPath(ticket),
        expose: async () => {
          await this.clones.expose(ticket);
          return () => this.clones.withdraw(ticket);
        },
      };
    });
  }
}
