// The copies of the trusted clone every run's clone is (ADR 0005, ADR 0006):
// a clonefile(2) copy the host sets up before any sandbox sees it, with no
// reflog, the Conductor's folder ignored, no ticket's commits the trusted
// clone keeps, the project's git hooks, the Claude token only when the role
// gets it (site-roles.ts), and the branch checked out at its sha. The agent's
// own clone is made the same way (run-clones.ts); every other site gets a
// copy of its own from TrustedCopies, removed when its run ends.
import { join } from 'node:path';
import { constants, existsSync } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { FolderCopies, removeFolder } from './folder-copies.ts';
import { tokenFile } from './host-files.ts';
import { hostGit, ownClone } from './host-git.ts';
import { SITE_ROLES, type CopyRole, type RunSiteRole } from './site-roles.ts';
import type { TrustedClone, TrustedOperations } from './trusted-clone.ts';

/** A site's own copy of the trusted clone. */
export interface SiteCopy {
  /** The copy, a clone whose git dir the site's sandbox may write. */
  readonly path: string;
  /** The sha origin gave for the base as the copy was made. */
  readonly base: string;
  /** Removes the copy, once the run has ended. */
  remove(): Promise<void>;
}

/** What gives each site that is not the agent's a copy of the trusted clone. */
export interface SiteCopies {
  /**
   * A copy of the trusted clone for `role`, holding the base as origin has
   * it now, with `branch` checked out at `sha` in its own checkout, and the
   * project's Claude token only when the role gets it.
   */
  copy(role: CopyRole, sha: string, branch: string): Promise<SiteCopy>;
}

export interface TrustedCopiesOptions {
  readonly trusted: TrustedClone;
  /** The project's clone, whose git hooks each copy gets, and the Claude token those that need it. */
  readonly clonePath: string;
  /** Where each role's copies live, which no sandbox sees; by default under the clone's .sandcastle. */
  readonly roots?: Partial<Record<CopyRole, string>>;
  /** Removes a copy's folder; by default whatever a sandbox did to it. */
  readonly removeFolder?: (path: string) => Promise<void>;
}

/** What git ignores in every run's clone: the Conductor's own folder, which holds the token. */
const EXCLUDE = '/.sandcastle/\n';

/**
 * Make the clone's token file at `path` the project's Claude token, or with
 * `token` false take away whatever is there, never through what an agent or
 * a commit left: whatever is at the path goes first, without following it,
 * and the file is made anew in a plain folder. Sandcastle reads that file on
 * the host for the sandbox's environment (ADR 0008).
 */
const placeToken = async (clonePath: string, path: string, token: boolean): Promise<void> => {
  const folder = join(path, '..');
  const found = await lstat(folder).catch(() => null);
  if (found && !found.isDirectory()) await unlink(folder);
  if (!found?.isDirectory()) await mkdir(folder);
  const leftover = await lstat(path).catch(() => null);
  if (leftover?.isDirectory()) await removeFolder(path);
  else if (leftover) await unlink(path);
  if (!token) return;
  const content = await readFile(tokenFile(clonePath));
  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(content);
  } finally {
    await file.close();
  }
};

/**
 * Make the clone's .sandcastle at `path` an empty folder of its own, whatever
 * a checkout or an agent left there, never through it: a commit may hold the
 * folder under another name the file system opens as .sandcastle, such as
 * `.ſandcastle` on APFS, with a `worktrees` link Sandcastle's worktree setup
 * would prune through (second adversarial review of #8). Run before the token
 * and before any call to Sandcastle.
 */
const emptyConductorFolder = async (path: string): Promise<void> => {
  const folder = join(path, '.sandcastle');
  const found = await lstat(folder).catch(() => null);
  if (found?.isDirectory()) await removeFolder(folder);
  else if (found) await unlink(folder);
  await mkdir(folder);
};

/** Give the clone at `path` the project's git hooks, which a person installed and no sandbox may write (ADR 0004). */
const addHooks = async (clonePath: string, path: string): Promise<void> => {
  const hooks = join(path, '.git', 'hooks');
  await rm(hooks, { recursive: true, force: true });
  const projectHooks = join(clonePath, '.git', 'hooks');
  if (existsSync(projectHooks)) await cp(projectHooks, hooks, { recursive: true });
  else await mkdir(hooks);
};

/**
 * Give the clone at `path` the project's git hooks and, when `role` gets it,
 * its Claude token, which Sandcastle reads from the clone's .sandcastle/.env;
 * for any other role, no .sandcastle/.env at all. Run before each sandbox,
 * after any checkout, which could bring a .env of the commit's: the hooks
 * folder is read-only to every sandbox, the token's folder is not.
 */
export const addHooksAndToken = async (
  clonePath: string,
  path: string,
  role: RunSiteRole,
): Promise<void> => {
  await addHooks(clonePath, path);
  await emptyConductorFolder(path);
  await placeToken(clonePath, tokenFile(path), SITE_ROLES[role].token);
};

/**
 * Throw unless git, looking from `path` as Sandcastle does, finds the git dir
 * of `path` itself: one it did not would be a clone above it.
 */
export const assertOwnGitDir = async (path: string): Promise<void> => {
  const found = (await hostGit(null, ['-C', path, 'rev-parse', '--absolute-git-dir'])).trim();
  const own = await realpath(join(path, '.git'));
  if ((await realpath(found)) !== own) {
    throw new Error(`git finds ${found} from ${path}, not the copy's own ${own}`);
  }
};

/**
 * Set up a new copy of the trusted clone at `path`, which no sandbox has
 * seen, for a run: no reflog, since logs is read-only to every sandbox
 * (sandbox-git.ts); the Conductor's folder ignored, so no commit takes the
 * token; no ticket's commits the trusted clone keeps; the project's hooks
 * and, when `role` gets it, its token; and `branch` checked out at `sha`.
 */
export const setUpCopy = async (
  clonePath: string,
  path: string,
  branch: string,
  sha: string,
  role: RunSiteRole,
): Promise<void> => {
  // First: a copy git finds no git dir of its own in would be a clone above it.
  await assertOwnGitDir(path);
  const git = (...args: string[]) => hostGit(ownClone(path), args);
  await git('config', 'core.logAllRefUpdates', 'false');
  await writeFile(join(path, '.git', 'info', 'exclude'), EXCLUDE);
  const kept = (await git('for-each-ref', '--format=delete %(refname)', 'refs/conductor')).trim();
  if (kept) await hostGit(ownClone(path), ['update-ref', '--stdin'], { input: `${kept}\n` });
  await addHooks(clonePath, path);
  await git('--work-tree', path, 'checkout', '--quiet', '-B', branch, sha);
  // After the checkout: the commit may hold a .sandcastle/.env, a link there,
  // or the whole folder under a name the file system opens as .sandcastle.
  await emptyConductorFolder(path);
  await placeToken(clonePath, tokenFile(path), SITE_ROLES[role].token);
};

/**
 * Copy the trusted clone to `path`, which must not exist, and set the copy
 * up for a run of `role` with setUpCopy: the one way a run's clone is made, a
 * site's copy or an agent's own (run-clones.ts).
 */
export const copyTrustedClone = async (
  trusted: Pick<TrustedOperations, 'copy'>,
  clonePath: string,
  path: string,
  branch: string,
  sha: string,
  role: RunSiteRole,
): Promise<void> => {
  await trusted.copy(path);
  await setUpCopy(clonePath, path, branch, sha, role);
};

/**
 * Copies of the trusted clone, one per site, made with clonefile(2) under the
 * project's clone's .sandcastle, and removed by a later one when a tick died
 * with one.
 */
export class TrustedCopies implements SiteCopies {
  private readonly trusted: TrustedClone;
  private readonly clonePath: string;
  private readonly copies: Map<string, FolderCopies>;
  private readonly roots: Partial<Record<CopyRole, string>>;
  private readonly remove: (path: string) => Promise<void>;

  constructor({
    trusted,
    clonePath,
    roots = {},
    removeFolder: remove = removeFolder,
  }: TrustedCopiesOptions) {
    this.trusted = trusted;
    this.clonePath = clonePath;
    this.roots = roots;
    this.copies = new Map();
    this.remove = remove;
  }

  /** The copies under `role`'s root, one FolderCopies per root. */
  private folders(role: CopyRole): FolderCopies {
    const root = this.roots[role] ?? SITE_ROLES[role].copy.root(this.clonePath);
    let found = this.copies.get(root);
    if (!found) {
      found = new FolderCopies(root, SITE_ROLES[role].copy.label, this.remove);
      this.copies.set(root, found);
    }
    return found;
  }

  /**
   * In one exclusive of the trusted clone, so no fetch writes it midway
   * through the copy: take `sha`, then copy. The base is the one the trusted
   * clone last fetched, the one the Conductor read the policy and the change
   * against moments before, not a newer one a second fetch could bring.
   */
  copy(role: CopyRole, sha: string, branch: string): Promise<SiteCopy> {
    const folders = this.folders(role);
    return this.trusted.exclusive(async (tx) => {
      await folders.removeDeadCopies();
      const base = await tx.lastBase();
      await tx.fetchCommit(sha);
      const { folder, remove } = await folders.make();
      try {
        const path = join(folder, 'clone');
        await copyTrustedClone(tx, this.clonePath, path, branch, sha, role);
        return { path, base, remove };
      } catch (error) {
        await remove();
        throw error;
      }
    });
  }
}
