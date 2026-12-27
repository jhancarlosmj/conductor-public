// The run site: the folder the host prepares for one role, holding a clone at
// one sha, and the sandbox that mounts it (CONTEXT.md, ADR 0006). Every role
// goes through the same steps, in the order ADR 0006 and ADR 0008 ask: the
// clone, made from the trusted clone and checked out, its .sandcastle emptied
// and given the Claude token or not (site-copies.ts); the ignored files,
// checked before any copy; the git paths no sandbox may write; a store copy;
// a copy of the toolchains, for the roles that get one (toolchains.ts);
// the sandbox on the clone's own checkout (site-sandbox.ts); and, as the run
// ends, the sandbox closed within its time and everything made for it
// removed, also when any step fails midway. The role alone decides what the
// site gets (SITE_ROLES, site-roles.ts), so no caller picks an unsafe mix.
import { dirname, join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  createSandbox as sandcastleCreateSandbox,
  type MountConfig,
  type Sandbox,
} from '@ai-hero/sandcastle';
import type { ServiceVariables } from './agent-runner.ts';
import { sandboxRunsDir } from './host-files.ts';
import type { IgnoredFiles } from './ignored-files.ts';
import {
  CLOSE_TIMEOUT_SECONDS,
  withTimeout,
  type SandboxStore,
  type StoreCopies,
} from './pnpm-store.ts';
import type { AgentClones } from './run-clones.ts';
import { FileSandboxRuns, type SandboxRuns } from './sandbox-runs.ts';
import { protectedGitPaths } from './sandbox-git.ts';
import { assertAgentToken } from './agent-token.ts';
import type { SiteCopies } from './site-copies.ts';
import type { SandboxToolchains, ToolchainCopies } from './toolchains.ts';
import {
  isAgentRequest,
  roleCopyOf,
  siteRoleOf,
  type AgentSiteRequest,
  type RunIdentity,
  type RunSiteRequest,
} from './site-roles.ts';
import { onSandboxFolder, siteSandbox, type SandboxProvider } from './site-sandbox.ts';
import {
  hostStrayKiller,
  type SandboxFolder,
  type StrayKiller,
  type StrayKills,
} from './stray-processes.ts';

/** A site, ready for its run. */
export interface RunSite {
  /** The clone the sandbox works on, its own checkout: where its commands run. */
  readonly path: string;
  /** The sandbox on the clone, which runs Claude or a command. */
  readonly sandbox: Sandbox;
  /**
   * The run's abort signal, given to every run and command of its sandbox, so
   * Sandcastle kills the run's group as it fires. Closing the site fires it
   * first, whatever ended the run: its end, a timeout, the brake or a failure.
   */
  readonly signal: AbortSignal;
  /** Fire the signal now, with `reason`, as a run's timeout does (ADR 0020). */
  abort(reason: unknown): void;
  /**
   * Fire the signal, kill the run's stray processes (ADR 0020), close the
   * sandbox within its time, kill any stray left again, then remove
   * everything made for the site. What will not go is said in the tick's log
   * and changes no outcome.
   */
  close(): Promise<void>;
}

/**
 * The agent's site. Closing it moves its clone back where no sandbox may
 * write, and fails when the clone does not come back.
 */
export interface AgentSite extends RunSite {
  /**
   * The commits on the ticket's branch since the run started, oldest first,
   * as the clone gives them, read once the site is closed.
   */
  commits(): Promise<string[]>;
}

/** How a site is opened beside its request. */
export interface SiteOpenOptions {
  /** What stops the run while it goes on, the brake: the site's own signal fires with it at once. */
  readonly signal?: AbortSignal;
}

/** What opens a site for a role. */
export interface RunSiteOpener {
  open(request: AgentSiteRequest, options?: SiteOpenOptions): Promise<AgentSite>;
  open(request: RunSiteRequest, options?: SiteOpenOptions): Promise<RunSite>;
}

/** What a site's sandbox is made with, as the role decided. */
export interface SiteProviderOptions {
  readonly variables: ServiceVariables;
  readonly store?: SandboxStore;
  /** The run's own copy of the project's toolchains, for a role that gets one. */
  readonly toolchains?: SandboxToolchains;
  readonly gitPaths: readonly MountConfig[];
  readonly mounts: readonly MountConfig[];
}

export interface RunSitesOptions {
  /** The project's clone, whose Claude token the roles that get one need. */
  readonly clonePath: string;
  /** The copies of the trusted clone every role but the agent works in. */
  readonly copies: SiteCopies;
  /** What gives each run a store copy of its own. */
  readonly stores: StoreCopies;
  /** What opens each agent's own clone, for the agent's site. */
  readonly agentClones?: AgentClones;
  /** The project's ignored files, when it names any. */
  readonly ignoredFiles?: IgnoredFiles | null;
  /** What gives each run a copy of the project's toolchains, when it names any. */
  readonly toolchains?: ToolchainCopies | null;
  /** The sandbox's provider; by default seatbelt() as siteSandbox makes it. */
  readonly provider?: (options: SiteProviderOptions) => SandboxProvider;
  /** Starts the sandbox on the clone's own checkout; by default Sandcastle's createSandbox() with head. */
  readonly createSandbox?: (cwd: string, provider: SandboxProvider) => Promise<Sandbox>;
  /** The git paths no sandbox may write; by default protectedGitPaths. */
  readonly gitPaths?: typeof protectedGitPaths;
  /** Writes the walk file into the harness's checkout; by default a new file, its folders made. */
  readonly writeFile?: (path: string, content: string) => Promise<void>;
  /** Refuses a project's clone with no Claude token; by default assertAgentToken. */
  readonly assertToken?: (clonePath: string) => Promise<void>;
  /** How long a sandbox may take to close before the site goes on without it. */
  readonly closeTimeoutMs?: number;
  /** Where each site declares its sandbox run; by default the clone's .sandcastle/sandbox-runs. */
  readonly runs?: SandboxRuns;
  /** What kills the stray processes of a run as it closes (ADR 0020); by default the host's. */
  readonly strays?: StrayKiller;
  /** Where each kill is recorded, for the tick's summary. */
  readonly kills?: StrayKills;
  readonly log?: (line: string) => void;
}

/** One undo step of a site, said in the log when it fails. */
interface Undo {
  readonly what: string;
  readonly run: () => Promise<void>;
  /** A step whose failure fails the close: the agent's clone left where its sandbox ran. */
  readonly fatal?: boolean;
}

/** The clone a site works in, as the steps after it need it. */
interface SiteClone {
  /** Where the host works on it. */
  readonly path: string;
  /** Where it is as its sandbox runs: `path`, but for the agent's clone. */
  readonly sandboxPath: string;
  /** The sha its checkout holds, what the ignored files are judged at. */
  readonly sha: string;
  /** The sha origin gave for the base as it was made or opened. */
  readonly base: string;
  /** Moves it where its sandbox may write, giving what moves it back. */
  readonly expose?: () => Promise<() => Promise<void>>;
  readonly commits?: () => Promise<string[]>;
}

/** The sites of a project's runs. */
export class RunSites implements RunSiteOpener {
  private readonly clonePath: string;
  private readonly copies: SiteCopies;
  private readonly stores: StoreCopies;
  private readonly agentClones: AgentClones | undefined;
  private readonly ignoredFiles: IgnoredFiles | null;
  private readonly toolchains: ToolchainCopies | null;
  private readonly provider: (options: SiteProviderOptions) => SandboxProvider;
  private readonly createSandbox: (cwd: string, provider: SandboxProvider) => Promise<Sandbox>;
  private readonly gitPaths: typeof protectedGitPaths;
  private readonly assertToken: (clonePath: string) => Promise<void>;
  private readonly writeFile: (path: string, content: string) => Promise<void>;
  private readonly closeTimeoutMs: number;
  private readonly runs: SandboxRuns;
  private readonly strays: StrayKiller;
  private readonly kills: StrayKills | undefined;
  private readonly log: (line: string) => void;

  constructor({
    clonePath,
    copies,
    stores,
    agentClones,
    ignoredFiles = null,
    toolchains = null,
    provider = ({ variables, store, toolchains: copy, gitPaths, mounts }) =>
      siteSandbox(variables, {
        ...(store ? { store } : {}),
        ...(copy ? { toolchains: copy } : {}),
        gitPaths,
        mounts,
      }),
    // The typings of 0.20.0 tell no provider from an isolated one, which head
    // refuses, so every provider reads as never there; seatbelt() is not one.
    createSandbox = (cwd, sandbox) =>
      sandcastleCreateSandbox({ branchStrategy: { type: 'head' }, cwd, sandbox: sandbox as never }),
    gitPaths = protectedGitPaths,
    assertToken = assertAgentToken,
    writeFile: write = async (path, content) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    },
    closeTimeoutMs = CLOSE_TIMEOUT_SECONDS * 1000,
    runs = new FileSandboxRuns(sandboxRunsDir(clonePath)),
    strays = hostStrayKiller,
    kills,
    log = (line) => console.error(line),
  }: RunSitesOptions) {
    this.clonePath = clonePath;
    this.copies = copies;
    this.stores = stores;
    this.agentClones = agentClones;
    this.ignoredFiles = ignoredFiles;
    this.toolchains = toolchains;
    this.provider = provider;
    this.createSandbox = createSandbox;
    this.gitPaths = gitPaths;
    this.assertToken = assertToken;
    this.writeFile = write;
    this.closeTimeoutMs = closeTimeoutMs;
    this.runs = runs;
    this.strays = strays;
    this.kills = kills;
    this.log = log;
  }

  /**
   * The site of `request.role`, every step in order, as SITE_ROLES says:
   * nothing it makes is left when a step fails, and close removes it all.
   */
  open(request: AgentSiteRequest, options?: SiteOpenOptions): Promise<AgentSite>;
  open(request: RunSiteRequest, options?: SiteOpenOptions): Promise<RunSite>;
  async open(
    request: RunSiteRequest,
    { signal: stopping }: SiteOpenOptions = {},
  ): Promise<RunSite | AgentSite> {
    // A run already stopped spends nothing.
    stopping?.throwIfAborted();
    const { role } = request;
    // The run's own signal, fired as the given one fires, at that moment (ADR 0020).
    const aborting = new AbortController();
    const follow = () => aborting.abort(stopping?.reason);
    stopping?.addEventListener('abort', follow, { once: true });
    const site = siteRoleOf(request);
    const undo: Undo[] = [];
    /** Undo every step, the last made first; a failure of one that must not fail is the caller's. */
    const undoAll = async () => {
      let fatal: unknown;
      for (const step of undo.reverse()) {
        await step.run().catch((error: unknown) => {
          this.log(`run site (${role}): ${step.what} failed: ${String(error)}`);
          if (step.fatal && fatal === undefined) fatal = error;
        });
      }
      undo.length = 0;
      if (fatal !== undefined) throw fatal;
    };
    try {
      // A missing token, ignored path or toolchain spends no clone, store or sandbox.
      if (site.token) await this.assertToken(this.clonePath);
      if (site.ignoredFiles) await this.ignoredFiles?.check();
      if (site.toolchains) await this.toolchains?.check();
      const clone = await this.cloneFor(request, undo);
      if (site.ignoredFiles) await this.ignoredFiles?.copyInto(clone.path, clone.sha);
      const file = site.file?.(request);
      if (file) await this.writeFile(join(clone.path, file.path), file.content);
      // Each site works on its clone's own checkout (ADR 0006), its git paths
      // made where the clone is now and mounted where its sandbox finds it.
      const gitPaths = await this.gitPaths(join(clone.path, '.git'), {
        ownCheckout: true,
        ...(clone.sandboxPath === clone.path ? {} : { mountedAt: join(clone.sandboxPath, '.git') }),
      });
      const store = await this.storeFor(request, clone.base, undo);
      const toolchains = site.toolchains ? await this.toolchainsFor(undo) : undefined;
      // The host's work on the agent's clone is done where no sandbox may
      // write; it moves where its sandbox may only now (run-clones.ts), before
      // the provider, as seatbelt() checks its mounts exist as it is made.
      if (clone.expose) {
        const withdraw = await clone.expose();
        undo.push({ what: 'withdrawing the clone', run: withdraw, fatal: true });
      }
      const provider = this.provider({
        variables: site.variables && 'variables' in request ? (request.variables ?? {}) : {},
        ...(store ? { store } : {}),
        ...(toolchains ? { toolchains } : {}),
        gitPaths,
        mounts: site.mountsOf(request),
      });
      // Declared as the sandbox starts, withdrawn only once it is closed: a
      // sandbox that did not close in its time may still run, so its run stays
      // declared until it does close, or its tick ends and the Sweep takes it.
      const { log, ...named } = site.declared(request);
      const identity: RunIdentity = { ...named, role };
      const { withdraw, recordFolder } = await this.runs.declare({
        ...identity,
        log,
        sha: clone.sha,
      });
      // The stray processes the host killed as the run closed, and how many were still
      // alive after the last kill, which keep the run declared.
      let killed = 0;
      let left = 0;
      let closing: Promise<unknown> | null = null;
      let closed = false;
      undo.push({
        what: 'withdrawing the sandbox run',
        run: async () => {
          // Still declared, so a later sweep finds the processes the kill left alive.
          if (left > 0) {
            this.log(
              `run site (${role}): the sandbox run stays declared while ${left} of its processes live`,
            );
            return;
          }
          if (closing === null || closed) return withdraw();
          this.log(`run site (${role}): the sandbox run stays declared until its sandbox closes`);
          void closing.finally(withdraw).catch(() => undefined);
        },
      });
      // The run's own folder, recorded as the provider makes it, before Sandcastle runs
      // anything in the sandbox: no process of the run is ever left with no folder declared.
      let folder: SandboxFolder | null = null;
      onSandboxFolder(provider, async (made) => {
        folder = made;
        await recordFolder(made);
      });
      const sandbox = await this.createSandbox(clone.sandboxPath, provider);
      const killStrays = async () => {
        if (folder === null) return;
        const count = (await this.strays.kill([folder])).get(folder);
        killed += count?.killed ?? 0;
        left = count?.left ?? 0;
      };
      // Undone last made first: the strays killed once the sandbox is closed,
      // or has had its time to, and before the declaration, the copy or the store go.
      undo.push({
        what: 'killing the stray processes',
        run: async () => {
          try {
            await killStrays();
          } finally {
            this.kills?.record({ ...identity, killed, left, deadTick: false });
          }
        },
      });
      undo.push({
        what: 'closing the sandbox',
        run: async () => {
          stopping?.removeEventListener('abort', follow);
          // A reason given before, a timeout's or the brake's, is kept.
          aborting.abort(new Error('the run is closing'));
          // Before the sandbox removes its home, so none of them loses it while it lives.
          await killStrays().catch((error: unknown) => {
            this.log(`run site (${role}): killing the stray processes failed: ${String(error)}`);
          });
          closing = sandbox.close().finally(() => {
            closed = true;
          });
          await withTimeout(closing, this.closeTimeoutMs, 'closing the sandbox');
        },
      });
      const opened = {
        path: clone.sandboxPath,
        sandbox,
        signal: aborting.signal,
        abort: (reason: unknown) => aborting.abort(reason),
        close: undoAll,
      };
      return clone.commits ? { ...opened, commits: clone.commits } : opened;
    } catch (error) {
      stopping?.removeEventListener('abort', follow);
      await undoAll().catch(() => undefined);
      throw error;
    }
  }

  /**
   * The clone `request`'s site works in: the agent's own, opened at the base
   * origin gave and kept as its ticket's, or a new copy of the trusted
   * clone, removed as the site closes.
   */
  private async cloneFor(request: RunSiteRequest, undo: Undo[]): Promise<SiteClone> {
    if (isAgentRequest(request)) {
      if (!this.agentClones) throw new Error("no agents' clones to open the agent's site in");
      const clone = await this.agentClones.open(request.ticket, request.branch);
      return {
        path: clone.path,
        sandboxPath: clone.sandboxPath,
        sha: clone.tip,
        base: clone.base,
        expose: () => clone.expose(),
        commits: () => clone.commits(),
      };
    }
    const { sha, branch } = roleCopyOf(request).checkout(request);
    const copy = await this.copies.copy(request.role, sha, branch);
    undo.push({ what: `removing the copy ${copy.path}`, run: () => copy.remove() });
    return { path: copy.path, sandboxPath: copy.path, sha, base: copy.base };
  }

  /**
   * The run's own copy of the project's toolchains, removed as the site
   * closes; none for a project that names none.
   */
  private async toolchainsFor(undo: Undo[]): Promise<SandboxToolchains | undefined> {
    if (!this.toolchains) return undefined;
    const copy = await this.toolchains.copy();
    undo.push({ what: `removing the toolchain copy ${copy.folder}`, run: () => copy.remove() });
    return { folder: copy.folder, path: copy.path };
  }

  /**
   * The store `request`'s sandbox gets, as its role says: a copy of the
   * run's own, from the role's base or else `cloneBase`, removed as the site
   * closes; the project's store a fill writes, which stays; or none.
   */
  private async storeFor(
    request: RunSiteRequest,
    cloneBase: string,
    undo: Undo[],
  ): Promise<SandboxStore | undefined> {
    const { store: plan } = siteRoleOf(request);
    if (plan.kind === 'none') return undefined;
    if (plan.kind === 'filled') return plan.of(request);
    const store = await this.stores.copy(plan.base?.(request) ?? cloneBase);
    undo.push({ what: `removing the store copy ${store.path}`, run: () => store.remove() });
    return store;
  }
}
