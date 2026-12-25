// The pnpm store each sandbox installs from (jhancarlosmj/conductor#5).
// Without one the sandbox's empty home holds the store, so every attempt
// downloads every package, and pnpm 12 cannot install at all: it locks its
// stores under /tmp/pnpm-store-operation-locks-<uid>, which seatbelt() denies.
// pnpm moves that folder under XDG_RUNTIME_DIR when it is set, so each run
// gets a lock folder of its own, and no sandbox shares one with another run or
// with the host's own pnpm.
//
// A store shared with write access would let one ticket's agent leave an
// altered package for the next. So the project's store, on the host and
// outside every clone, is written only by a fetch of the base's lockfile, in
// a sandbox of its own on the sha origin gave for the base, in a store-fill
// run site of its own (run-site.ts, ADR 0006). Each run gets its
// own copy, made with clonefile(2), which APFS makes in seconds without copying
// a byte, and removed when the run ends: what an agent changes in it, or
// downloads for a package the base does not have yet, reaches no other run.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cloneFolder, FolderCopies, removeFolder } from './folder-copies.ts';
import type { Locks } from './lock.ts';
import { SHA } from './shared-clone.ts';
import { tail } from './tail.ts';
import type { RunSite } from './run-site.ts';
import type { HooksCheckSiteRequest, StoreFillSiteRequest } from './site-roles.ts';
import type { TrustedClone } from './trusted-clone.ts';

/** The variable pnpm reads its store's folder from. */
export const STORE_VARIABLE = 'PNPM_CONFIG_STORE_DIR';

/** The variable pnpm 12 puts its lock folder under, in place of /tmp. */
export const LOCKS_VARIABLE = 'XDG_RUNTIME_DIR';

/** The lock held while the store is filled or copied, so no copy catches a fill midway. */
export const STORE_LOCK = 'pnpm-store';

/** The lockfile whose packages the store is filled with. */
export const LOCKFILE = 'pnpm-lock.yaml';

/** How long a fill may take before it is stopped, and the store's lock with it. */
export const FILL_TIMEOUT_MINUTES = 30;

/** The throwaway branch the store's fill checks out the base on. */
export const fillBranch = (base: string) => `conductor-pnpm-fetch/${base.slice(0, 12)}`;

/** The throwaway branch the check of the clone's git hooks checks out the base on. */
export const hooksCheckBranch = (base: string) => `conductor-hooks-check/${base.slice(0, 12)}`;

/** A pnpm store as a sandbox gets it: the store, and the folder pnpm locks it in. */
export interface SandboxStore {
  /** The store's folder, writable. */
  readonly path: string;
  /** The folder pnpm puts its lock folder in, writable, the run's own. */
  readonly locks: string;
}

/** A run's own copy of the store. */
export interface StoreCopy extends SandboxStore {
  /** Removes the copy, once the run has ended. */
  remove(): Promise<void>;
}

/** What gives each run a store of its own. */
export interface StoreCopies {
  /** A copy of the store, filled first from the commit `base` when it was not yet. */
  copy(base: string): Promise<StoreCopy>;
}

/**
 * Fills the store with the packages the lockfile at the commit `base` names.
 * Resolves to true when the base needs no fill again, false when the next run
 * should try once more.
 */
export type FillStore = (store: SandboxStore, base: string) => Promise<boolean>;

/** `promise`, or an error saying what took longer than `ms`. */
export const withTimeout = async <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
  });
  // The command that lost the race still ends, once its sandbox closes.
  promise.catch(() => undefined);
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/** One word for /bin/sh. */
const shellWord = (arg: string) =>
  /^[\w./:=@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;

/** A command as a person types it in a shell. */
export const shellCommand = (argv: readonly string[]) => argv.map(shellWord).join(' ');

/**
 * The command a person runs on the host to write the project's git hooks into
 * the clone, safely: the installer comes from the base as origin gave it, in
 * an export from the trusted clone, which no sandbox mounts, never from a
 * checkout of the project's clone, which `exportBase` writes to its standard
 * output (TrustedClone.exportCommand). GIT_DIR points it at the clone's git dir,
 * whose hooks every run's clone takes its own from.
 */
export const hooksInstallCommand = (
  gitHooksInstall: readonly string[],
  { clonePath, exportBase }: { clonePath: string; exportBase: string },
): string =>
  [
    'd=$(mktemp -d)',
    `${exportBase} | tar -x -C "$d"`,
    `(cd "$d" && GIT_DIR=${shellWord(join(clonePath, '.git'))} GIT_NO_REPLACE_OBJECTS=1 ${shellCommand(gitHooksInstall)})`,
  ].join(' && ');

/**
 * What the last check of the project's git hooks found at each base, kept
 * for the tick's process (jhancarlosmj/conductor#27): the check's warning
 * goes to the log, which no person reads, so a walk whose install fails
 * says it in the comment that leaves its ticket to a person.
 */
export class HooksChecks {
  readonly #matched = new Map<string, boolean>();

  record(base: string, matched: boolean): void {
    this.#matched.set(base, matched);
  }

  /** Whether the clone's hooks were the base's at the last check; undefined with none yet. */
  matched(base: string): boolean | undefined {
    return this.#matched.get(base);
  }
}

/** What opens the sites a fill and the check of the hooks run in. */
export interface StoreFillSites {
  open(request: StoreFillSiteRequest | HooksCheckSiteRequest): Promise<RunSite>;
}

export interface StoreFillOptions {
  /** The project's clone, whose git hooks every run's clone takes. */
  readonly clonePath: string;
  /** The trusted clone, which the base is read from and no sandbox mounts (ADR 0005). */
  readonly trusted: Pick<TrustedClone, 'hasFile' | 'exportCommand'>;
  /**
   * What gives each fill and each check a site of its own: a copy of the
   * trusted clone with the project's git hooks, removed when it ends, and a
   * sandbox on its own checkout (ADR 0006): no agent can write the objects
   * the store is filled from, nor a git dir the host runs Sandcastle's git in.
   */
  readonly sites: StoreFillSites;
  /**
   * The command, run from the checkout's root, that writes the project's git
   * hooks and writes nothing when they are in place (jhancarlosmj/conductor#5).
   */
  readonly gitHooksInstall?: readonly string[];
  /** Where each check of the git hooks records what it found. */
  readonly hooksChecks?: HooksChecks;
  readonly timeoutMs?: number;
}

/** How long a run's sandbox may take to close before the host goes on without it. */
export const CLOSE_TIMEOUT_SECONDS = 120;

/**
 * The store's fill. `pnpm fetch` runs in a sandbox of its own, on the commit
 * `base` in a copy of the trusted clone of its own, which got the base from
 * origin itself: an agent can write the refs and the objects of its own
 * clone, so nothing of it reaches the store. The fetch runs no install script
 * but does run the base's own pnpm settings and .pnpmfile.cjs, code that a
 * reviewer passed and the Conductor merged. A base without a lockfile has
 * nothing to fetch.
 *
 * With `gitHooksInstall`, a second sandbox, in a copy of its own with the
 * project's git hooks and no store, runs that command at the base: it can
 * write no hook, so it fails when the project's hooks are not the base's. Its
 * answer only decides whether the tick warns, with the safe command that puts
 * the hooks right, and asks to be tried again. The warning goes to the log,
 * and through `hooksChecks` to the comment of a walk whose install then fails.
 *
 * Each site's sandbox is given CLOSE_TIMEOUT_SECONDS to close, so a process
 * that escaped its sandbox's group never keeps the store's lock; the sandbox
 * works on the copy's own checkout, so Sandcastle makes no worktree, and no
 * git of the host runs on what the sandbox left there before the copy goes.
 */
export const storeFill = ({
  clonePath,
  trusted,
  sites,
  gitHooksInstall,
  hooksChecks,
  timeoutMs = FILL_TIMEOUT_MINUTES * 60_000,
}: StoreFillOptions): FillStore => {
  /** Run `use` in the site `request` opens, and close it, whatever happens. */
  const inSite = async <T>(
    request: StoreFillSiteRequest | HooksCheckSiteRequest,
    use: (
      exec: (command: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
    ) => Promise<T>,
  ): Promise<T> => {
    const site = await sites.open(request);
    try {
      // A command past its time, or one that failed, is stopped at that moment: its
      // site's signal fires (ADR 0020).
      return await use((command) =>
        withTimeout(site.sandbox.exec(command, { signal: site.signal }), timeoutMs, command).catch(
          (error: unknown) => {
            site.abort(error);
            throw error;
          },
        ),
      );
    } finally {
      await site.close();
    }
  };

  return async (store, base) => {
    // Read from the trusted clone, which holds the base and no sandbox mounts.
    // A read that fails, such as a base that does not come intact, skips the
    // fill this time but never the check of the hooks; the next run tries it
    // again, since the base is not marked filled.
    const hasLockfile = await trusted.hasFile(base, LOCKFILE).catch((error: unknown) => {
      const said = error instanceof Error ? error.message : String(error);
      console.error(`pnpm store not filled from ${base}: its lockfile could not be read: ${said}`);
      return null;
    });
    const read = hasLockfile !== null;
    if (hasLockfile) {
      await inSite({ role: 'store-fill', base, branch: fillBranch(base), store }, async (exec) => {
        const fetched = await exec('pnpm fetch');
        if (fetched.exitCode !== 0) {
          const said = tail(fetched.stderr || fetched.stdout) ?? '';
          throw new Error(`pnpm fetch exited ${fetched.exitCode}: ${said}`);
        }
      });
    }
    if (!gitHooksInstall) return read;
    const hooksMatch = await inSite(
      { role: 'hooks-check', base, branch: hooksCheckBranch(base) },
      async (exec) => (await exec(shellCommand(gitHooksInstall))).exitCode === 0,
    );
    hooksChecks?.record(base, hooksMatch);
    if (hooksMatch) return read;
    console.error(
      `the git hooks in ${clonePath} are not those of ${base}, so installs in the sandbox fail: ` +
        `run this on the host: ${hooksInstallCommand(gitHooksInstall, { clonePath, exportBase: trusted.exportCommand(base) })}`,
    );
    return false;
  };
};

export interface ProjectStoreOptions {
  /** Removes a copy's folder; by default whatever an agent did to it. */
  readonly removeFolder?: (path: string) => Promise<void>;
}

/** The project's store, its runs' copies, and which base filled it last. */
export class ProjectStore implements StoreCopies {
  private readonly root: string;
  private readonly store: string;
  private readonly filledFile: string;
  private readonly locks: Locks;
  private readonly fill: FillStore;
  private readonly copies: FolderCopies;
  private readonly remove: (path: string) => Promise<void>;

  /** Everything lives under `root`, which no sandbox sees. */
  constructor(root: string, locks: Locks, fill: FillStore, options: ProjectStoreOptions = {}) {
    this.root = root;
    this.store = join(root, 'store');
    this.filledFile = join(root, 'filled-base');
    this.locks = locks;
    this.fill = fill;
    this.remove = options.removeFolder ?? removeFolder;
    this.copies = new FolderCopies(root, 'pnpm store copy', this.remove);
  }

  copy(base: string): Promise<StoreCopy> {
    if (!SHA.test(base))
      return Promise.reject(new Error(`no store copy at ${JSON.stringify(base)}: not a sha`));
    return this.locks.hold(STORE_LOCK, async () => {
      await mkdir(this.store, { recursive: true });
      await this.copies.removeDeadCopies();
      await this.fillFrom(base);
      const { folder, remove } = await this.copies.make();
      const path = join(folder, 'store');
      const locks = join(folder, 'locks');
      await cloneFolder(this.store, path);
      await mkdir(locks, { mode: 0o700 });
      return { path, locks, remove };
    });
  }

  /**
   * Fill the store from `base` unless it already was. A fill that fails keeps
   * whatever packages it fetched before it stopped, each one whole, as pnpm
   * writes them: the run installs what the store still lacks into its own
   * copy, and the next run tries the fill again.
   */
  private async fillFrom(base: string): Promise<void> {
    const last = await readFile(this.filledFile, 'utf8').catch(() => null);
    if (last === base) return;
    const locks = join(this.root, 'fill-locks');
    try {
      await this.remove(locks);
      await mkdir(locks, { mode: 0o700 });
      if (await this.fill({ path: this.store, locks }, base)) {
        await writeFile(this.filledFile, base);
      }
    } catch (error) {
      console.error(
        `pnpm store not filled from ${base}, the run downloads what it lacks: ${error}`,
      );
    }
  }
}
