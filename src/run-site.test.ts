// The run site of each role (jhancarlosmj/conductor#11), with every step it
// takes replaced by one that writes down what it was asked, so a table can
// say, per role, the order of the steps and what the site gets, and a failure
// injected at each step shows that whatever was made before it goes again.
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MountConfig, Sandbox, SandboxProvider } from '@ai-hero/sandcastle';
import { describe, expect, it, vi } from 'vitest';
import type { IgnoredFiles } from './ignored-files.ts';
import type { AgentClones } from './run-clones.ts';
import { reviewBranch, sandboxRunsDir, walkHarnessBranch, walkStackBranch } from './host-files.ts';
import { processIdentity } from './lock.ts';
import type { StoreCopies } from './pnpm-store.ts';
import { RunSites, type RunSitesOptions, type SiteProviderOptions } from './run-site.ts';
import { assertAgentToken, TOKEN_KEY } from './agent-token.ts';
import type { SiteCopies } from './site-copies.ts';
import { SITE_ROLES, type ReviewerSiteRequest, type RunSiteRequest } from './site-roles.ts';
import { StrayKills } from './stray-processes.ts';
import type { ToolchainCopies } from './toolchains.ts';
import { testFolder } from '../test/sandbox-folder.ts';

const SHA = 'a'.repeat(40);
/** The sandbox folder seatbelt() made for a run (ADR 0020). */
const FOLDER = testFolder();
/** The sha origin gave for the base as a copy was made. */
const BASE = 'b'.repeat(40);
/** The exact base a walk's harness is checked out at, and its store copied from. */
const WALK_BASE = 'c'.repeat(40);

/** A project's clone with the Claude token, as a person writes it. */
const projectClone = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-run-site-'));
  await mkdir(join(dir, '.sandcastle'));
  await writeFile(join(dir, '.sandcastle', '.env'), `${TOKEN_KEY}=abc\n`);
  return dir;
};

/** The step a test makes fail, by the name it is written down under. */
type Failing = string | undefined;

/** Every step of a site, written down in `events`, the one named `failing` throwing. */
const recordingSteps = (events: string[], failing: Failing) => {
  const step = async (name: string) => {
    events.push(name);
    if (name === failing) throw new Error(`${name} failed`);
  };
  /** What the provider was given, per site opened. */
  const provided: SiteProviderOptions[] = [];
  /** What each copy was asked for. */
  const copied: { role: string; sha: string; branch: string }[] = [];
  const copies: SiteCopies = {
    copy: async (role, sha, branch) => {
      copied.push({ role, sha, branch });
      await step('copy made');
      return { path: '/copies/1/clone', base: BASE, remove: () => step('copy removed') };
    },
  };
  const stores: StoreCopies = {
    copy: async (base) => {
      await step(`store copied at ${base}`);
      return {
        path: '/stores/1/store',
        locks: '/stores/1/locks',
        remove: () => step('store removed'),
      };
    },
  };
  const agentClones: AgentClones = {
    open: async (ticket, branch) => {
      await step(`clone of ${ticket} opened on ${branch}`);
      const expose = async () => {
        await step('clone exposed');
        return () => step('clone withdrawn');
      };
      return {
        path: RUN_CLONE,
        base: BASE,
        tip: TIP,
        start: TIP,
        sandboxPath: RUN_EXPOSED,
        commits: async () => {
          await step('commits read');
          return [SHA];
        },
        expose,
      };
    },
  };
  const ignoredFiles: IgnoredFiles = {
    check: () => step('ignored files checked'),
    copyInto: (path, sha) => step(`ignored files copied into ${path} at ${sha}`),
  };
  const sandbox = { close: async () => (await step('sandbox closed'), {}) } as unknown as Sandbox;
  const options = {
    copies,
    stores,
    agentClones,
    ignoredFiles,
    assertToken: async (clonePath: string) => {
      await assertAgentToken(clonePath);
      await step('token checked');
    },
    gitPaths: async (gitDir: string, options?: { ownCheckout?: boolean; mountedAt?: string }) => {
      await step(
        `git paths of ${gitDir}${options?.ownCheckout ? ' (own checkout)' : ''}` +
          (options?.mountedAt ? ` mounted at ${options.mountedAt}` : ''),
      );
      const logs = join(options?.mountedAt ?? gitDir, 'logs');
      return [{ hostPath: logs, sandboxPath: logs, readonly: true }] as MountConfig[];
    },
    provider: (given: SiteProviderOptions) => {
      provided.push(given);
      return { name: 'fake' } as unknown as SandboxProvider;
    },
    writeFile: (path: string) => step(`walk file written to ${path}`),
    createSandbox: async (cwd: string) => {
      await step(`sandbox on ${cwd}`);
      return sandbox;
    },
    log: () => undefined,
  } satisfies Omit<RunSitesOptions, 'clonePath'>;
  return { options, provided, copied };
};

/** The tip of the agent's branch in its clone as the run starts. */
const TIP = 'd'.repeat(40);
/** Where the agent's clone stays between runs, and where it is while its sandbox runs. */
const RUN_CLONE = '/clone/.sandcastle/runs/5/clone';
const RUN_EXPOSED = '/clone/.sandcastle/runs/5/exposed';

/** The project's store, which only the fill writes. */
const FILLED = { path: '/pnpm/store', locks: '/pnpm/fill-locks' };

const VARIABLES = { TEST_POSTGRES_URL: 'postgres://127.0.0.1:1/db' };

/** The logs Sandcastle writes for the agent's run and a reviewer's. */
const AGENT_LOG = '/clone/.sandcastle/logs/agent-5-x--5.log';
const REVIEW_LOG = '/clone/.sandcastle/logs/conductor-review-5-aaaaaaaaaaaa--5-release.log';

/**
 * A provider that makes its sandbox in `folder`, as seatbelt() makes its own in a folder
 * of its own with the home in it, and the start of a sandbox that has it make one.
 */
const madeIn = (folder: string, sandbox: object, home = `${folder}/home`) => ({
  provider: () =>
    ({
      name: 'fake',
      create: async () => ({ sandboxHomedir: home, worktreePath: '/w' }),
    }) as unknown as SandboxProvider,
  createSandbox: async (_: string, provider: SandboxProvider) => {
    await (provider as unknown as { create(options: object): Promise<unknown> }).create({});
    return sandbox as Sandbox;
  },
});

/** The sandbox runs declared in the project's clone at `clonePath`, and anything else there. */
const declarations = async (clonePath: string) => {
  const dir = sandboxRunsDir(clonePath);
  const names = await readdir(dir).catch(() => [] as string[]);
  return Promise.all(
    names.map(async (name) => ({
      name,
      run: JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, unknown>,
    })),
  );
};

/** Each role's site: what it is opened with, its steps in order, and what closing it undoes. */
const ROLES: readonly {
  readonly request: RunSiteRequest;
  readonly steps: readonly string[];
  readonly closing: readonly string[];
  /** What the one copy was asked for; none for the agent, whose clone is its ticket's. */
  readonly copy: { role: string; sha: string; branch: string } | undefined;
  /** Where the site's clone is as its sandbox runs, by default the copy. */
  readonly path?: string;
  readonly variables: Record<string, string>;
  readonly store: string | undefined;
  readonly mounts: readonly MountConfig[];
  /** What the site declares of its sandbox run, but its start and its process. */
  readonly declared: {
    readonly ticket: number | null;
    readonly role: string;
    readonly reviewer: string | null;
    readonly sha: string;
    readonly log: string | null;
  };
}[] = [
  {
    request: {
      role: 'agent',
      ticket: 5,
      branch: 'agent/5-x',
      log: AGENT_LOG,
      variables: VARIABLES,
    },
    steps: [
      'token checked',
      'ignored files checked',
      'clone of 5 opened on agent/5-x',
      `ignored files copied into ${RUN_CLONE} at ${TIP}`,
      `git paths of ${RUN_CLONE}/.git (own checkout) mounted at ${RUN_EXPOSED}/.git`,
      `store copied at ${BASE}`,
      'clone exposed',
      `sandbox on ${RUN_EXPOSED}`,
    ],
    closing: ['sandbox closed', 'clone withdrawn', 'store removed'],
    copy: undefined,
    path: RUN_EXPOSED,
    variables: VARIABLES,
    store: '/stores/1/store',
    mounts: [],
    declared: { ticket: 5, role: 'agent', reviewer: null, sha: TIP, log: AGENT_LOG },
  },
  {
    request: {
      role: 'reviewer',
      ticket: 5,
      sha: SHA,
      reviewer: 'release',
      log: REVIEW_LOG,
      screens: '/clone/.sandcastle/walks/5/x',
      variables: VARIABLES,
    },
    steps: [
      'token checked',
      'ignored files checked',
      'copy made',
      `ignored files copied into /copies/1/clone at ${SHA}`,
      'git paths of /copies/1/clone/.git (own checkout)',
      `store copied at ${BASE}`,
      'sandbox on /copies/1/clone',
    ],
    closing: ['sandbox closed', 'store removed', 'copy removed'],
    copy: { role: 'reviewer', sha: SHA, branch: reviewBranch(5, SHA) },
    variables: VARIABLES,
    store: '/stores/1/store',
    mounts: [
      {
        hostPath: '/clone/.sandcastle/walks/5/x',
        sandboxPath: '/clone/.sandcastle/walks/5/x',
        readonly: true,
      },
    ],
    declared: { ticket: 5, role: 'reviewer', reviewer: 'release', sha: SHA, log: REVIEW_LOG },
  },
  {
    request: {
      role: 'walk-stack',
      ticket: 5,
      sha: SHA,
      base: WALK_BASE,
      harness: '/walk-copies/harness',
      stackLog: '/walks/5/.stack-log/stack.log',
      variables: VARIABLES,
    },
    steps: [
      'ignored files checked',
      'copy made',
      `ignored files copied into /copies/1/clone at ${SHA}`,
      'git paths of /copies/1/clone/.git (own checkout)',
      `store copied at ${WALK_BASE}`,
      'sandbox on /copies/1/clone',
    ],
    closing: ['sandbox closed', 'store removed', 'copy removed'],
    copy: { role: 'walk-stack', sha: SHA, branch: walkStackBranch(5, SHA) },
    variables: VARIABLES,
    store: '/stores/1/store',
    mounts: [
      { hostPath: '/walk-copies/harness', sandboxPath: '/walk-copies/harness', readonly: true },
      // The one file of the host it writes beyond its copy, which the harness reads (jhancarlosmj/conductor#34).
      { hostPath: '/walks/5/.stack-log/stack.log', sandboxPath: '/walks/5/.stack-log/stack.log' },
    ],
    declared: { ticket: 5, role: 'walk-stack', reviewer: null, sha: SHA, log: null },
  },
  {
    request: {
      role: 'walk-harness',
      ticket: 5,
      base: WALK_BASE,
      walkFile: { path: 'walks/5.mjs', content: 'walk' },
      results: '/walks/5/r',
      channel: ['/walks/5/.channel/from-child', '/walks/5/.channel/to-child'],
      stackLog: '/walks/5/.stack-log/stack.log',
    },
    steps: [
      'copy made',
      'walk file written to /copies/1/clone/walks/5.mjs',
      'git paths of /copies/1/clone/.git (own checkout)',
      `store copied at ${WALK_BASE}`,
      'sandbox on /copies/1/clone',
    ],
    closing: ['sandbox closed', 'store removed', 'copy removed'],
    copy: { role: 'walk-harness', sha: WALK_BASE, branch: walkHarnessBranch(5, WALK_BASE) },
    variables: {},
    store: '/stores/1/store',
    mounts: [
      { hostPath: '/walks/5/r', sandboxPath: '/walks/5/r' },
      { hostPath: '/walks/5/.channel/from-child', sandboxPath: '/walks/5/.channel/from-child' },
      { hostPath: '/walks/5/.channel/to-child', sandboxPath: '/walks/5/.channel/to-child' },
      // The stack's log, read-only, and nothing else of the stack (jhancarlosmj/conductor#34).
      {
        hostPath: '/walks/5/.stack-log/stack.log',
        sandboxPath: '/walks/5/.stack-log/stack.log',
        readonly: true,
      },
    ],
    declared: { ticket: 5, role: 'walk-harness', reviewer: null, sha: WALK_BASE, log: null },
  },
  {
    request: {
      role: 'store-fill',
      base: BASE,
      branch: 'conductor-pnpm-fetch/bbbbbbbbbbbb',
      store: FILLED,
    },
    steps: [
      'copy made',
      'git paths of /copies/1/clone/.git (own checkout)',
      'sandbox on /copies/1/clone',
    ],
    closing: ['sandbox closed', 'copy removed'],
    copy: { role: 'store-fill', sha: BASE, branch: 'conductor-pnpm-fetch/bbbbbbbbbbbb' },
    variables: {},
    store: FILLED.path,
    mounts: [],
    declared: { ticket: null, role: 'store-fill', reviewer: null, sha: BASE, log: null },
  },
  {
    request: { role: 'hooks-check', base: BASE, branch: 'conductor-hooks-check/bbbbbbbbbbbb' },
    steps: [
      'copy made',
      'git paths of /copies/1/clone/.git (own checkout)',
      'sandbox on /copies/1/clone',
    ],
    closing: ['sandbox closed', 'copy removed'],
    copy: { role: 'hooks-check', sha: BASE, branch: 'conductor-hooks-check/bbbbbbbbbbbb' },
    variables: {},
    store: undefined,
    mounts: [],
    declared: { ticket: null, role: 'hooks-check', reviewer: null, sha: BASE, log: null },
  },
];

const REVIEWER = ROLES.find((role) => role.request.role === 'reviewer')!;

describe('RunSites', () => {
  it.each(ROLES.map((role) => [role.request.role, role] as const))(
    'opens the %s site step by step, with what its role gets, and closing it undoes every step',
    async (_, role) => {
      const events: string[] = [];
      const { options, provided, copied } = recordingSteps(events, undefined);
      const sites = new RunSites({ clonePath: await projectClone(), ...options });

      const site = await sites.open(role.request);

      expect(events).toEqual(role.steps);
      const path = role.path ?? '/copies/1/clone';
      expect(site.path).toBe(path);
      expect(copied).toEqual(role.copy ? [role.copy] : []);
      expect(provided).toHaveLength(1);
      expect(provided[0]?.variables).toEqual(role.variables);
      expect(provided[0]?.store?.path).toBe(role.store);
      expect(provided[0]?.gitPaths).toEqual([
        { hostPath: `${path}/.git/logs`, sandboxPath: `${path}/.git/logs`, readonly: true },
      ]);
      expect(provided[0]?.mounts).toEqual(role.mounts);

      await site.close();
      expect(events.slice(role.steps.length)).toEqual(role.closing);
    },
  );

  it.each(
    ROLES.flatMap((role) =>
      role.steps.map((failing, at) => [role.request.role, failing, role, at] as const),
    ),
  )(
    'opens no %s site when %s fails, and undoes every step made before it',
    async (_, failing, role, at) => {
      const events: string[] = [];
      const { options } = recordingSteps(events, failing);
      const sites = new RunSites({ clonePath: await projectClone(), ...options });

      await expect(sites.open(role.request)).rejects.toThrow(`${failing} failed`);

      const made = role.steps.slice(0, at);
      // Each step made is undone, the last made first: the same undo as closing.
      const undone = role.closing.filter((undo) => made.some((step) => undoes(step) === undo));
      expect(events).toEqual([...made, failing, ...undone]);
    },
  );

  it("refuses a reviewer's site with no Claude token in the project's clone, before any copy", async () => {
    const events: string[] = [];
    const { options } = recordingSteps(events, undefined);
    const sites = new RunSites({
      clonePath: await mkdtemp(join(tmpdir(), 'no-token-')),
      ...options,
    });

    await expect(sites.open(REVIEWER.request)).rejects.toThrow('.sandcastle/.env is missing');
    expect(events).toEqual([]);
  });

  it("gives the check of the git hooks a hooks-check site with no store at all, and never removes the project's store", async () => {
    const events: string[] = [];
    const { options, provided } = recordingSteps(events, undefined);
    const sites = new RunSites({ clonePath: await projectClone(), ...options });

    const filling = await sites.open({
      role: 'store-fill',
      base: BASE,
      branch: 'b',
      store: FILLED,
    });
    await filling.close();
    const checking = await sites.open({ role: 'hooks-check', base: BASE, branch: 'c' });
    await checking.close();

    expect(provided.map((given) => given.store)).toEqual([FILLED, undefined]);
    expect(events.filter((event) => event.startsWith('store'))).toEqual([]);
  });

  it.each(
    ROLES.filter(({ request }) =>
      ['walk-stack', 'walk-harness', 'store-fill', 'hooks-check'].includes(request.role),
    ),
  )(
    'opens a $request.role site in a project with no Claude token, and asks its copy for none',
    async (role) => {
      const events: string[] = [];
      const { options } = recordingSteps(events, undefined);
      const clonePath = await mkdtemp(join(tmpdir(), 'conductor-run-site-'));

      await (await new RunSites({ clonePath, ...options }).open(role.request)).close();

      expect(events).not.toContain('token checked');
      expect(SITE_ROLES[role.request.role].token).toBe(false);
    },
  );

  it('gives a reviewer with no walk results no mount at all, and a site told no variables none', async () => {
    const { options, provided } = recordingSteps([], undefined);
    const sites = new RunSites({ clonePath: await projectClone(), ...options });
    const { ticket, sha, reviewer, log } = REVIEWER.request as ReviewerSiteRequest;

    await (await sites.open({ role: 'reviewer', ticket, sha, reviewer, log })).close();
    await (await sites.open({ role: 'agent', ticket: 5, branch: 'b', log: AGENT_LOG })).close();

    expect(provided.map(({ mounts, variables }) => ({ mounts, variables }))).toEqual([
      { mounts: [], variables: {} },
      { mounts: [], variables: {} },
    ]);
  });

  it("gives the walk's harness none of the ignored files, not even their check", async () => {
    const events: string[] = [];
    const { options } = recordingSteps(events, undefined);
    const harness = ROLES.find(({ request }) => request.role === 'walk-harness')!;

    await (
      await new RunSites({ clonePath: await projectClone(), ...options }).open(harness.request)
    ).close();

    expect(events.filter((e) => e.startsWith('ignored files'))).toEqual([]);
  });

  it("gives the agent's site the commits of its clone, read once the clone is back where it stays", async () => {
    const events: string[] = [];
    const { options } = recordingSteps(events, undefined);
    const sites = new RunSites({ clonePath: await projectClone(), ...options });

    const site = await sites.open({
      role: 'agent',
      ticket: 5,
      branch: 'agent/5-x',
      log: AGENT_LOG,
    });
    await site.close();

    expect(await site.commits()).toEqual([SHA]);
    expect(events.slice(-2)).toEqual(['store removed', 'commits read']);
  });

  it("fails closing the agent's site when its clone does not come back, once the rest is undone", async () => {
    const events: string[] = [];
    const { options } = recordingSteps(events, 'clone withdrawn');
    const sites = new RunSites({ clonePath: await projectClone(), ...options });

    const site = await sites.open({
      role: 'agent',
      ticket: 5,
      branch: 'agent/5-x',
      log: AGENT_LOG,
    });

    await expect(site.close()).rejects.toThrow('clone withdrawn failed');
    expect(events.slice(-3)).toEqual(['sandbox closed', 'clone withdrawn', 'store removed']);
  });

  it("makes the agent's sandbox only once its clone is where the git mounts are, as seatbelt() checks they exist", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'conductor-exposed-')));
    const kept = join(root, 'clone');
    const exposed = join(root, 'exposed');
    await mkdir(join(kept, '.git', 'logs'), { recursive: true });
    const events: string[] = [];
    const { options } = recordingSteps(events, undefined);
    const agentClones: AgentClones = {
      open: async () => ({
        path: kept,
        base: BASE,
        tip: TIP,
        start: TIP,
        sandboxPath: exposed,
        commits: async () => [],
        expose: async () => {
          await rename(kept, exposed);
          events.push('clone exposed');
          return () => rename(exposed, kept);
        },
      }),
    };
    const sites = new RunSites({
      clonePath: await projectClone(),
      ...options,
      agentClones,
      // As seatbelt() does as it is made (resolveUserMounts in Sandcastle).
      provider: ({ gitPaths }) => {
        for (const mount of gitPaths) {
          if (!existsSync(mount.hostPath)) {
            throw new Error(`Mount hostPath does not exist: ${mount.hostPath}`);
          }
        }
        events.push('sandbox made');
        return { name: 'fake' } as unknown as SandboxProvider;
      },
    });

    const site = await sites.open({
      role: 'agent',
      ticket: 5,
      branch: 'agent/5-x',
      log: AGENT_LOG,
    });
    await site.close();

    expect(events.filter((e) => e === 'clone exposed' || e === 'sandbox made')).toEqual([
      'clone exposed',
      'sandbox made',
    ]);
    expect(existsSync(kept)).toBe(true);
  });

  it('closes within its time a sandbox that never closes, and still removes the rest, saying so', async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const { options } = recordingSteps(events, undefined);
    const sites = new RunSites({
      clonePath: await projectClone(),
      ...options,
      createSandbox: async () =>
        ({ close: () => new Promise<never>(() => undefined) }) as unknown as Sandbox,
      closeTimeoutMs: 20,
      log: (line) => lines.push(line),
    });

    const site = await sites.open(REVIEWER.request);
    await site.close();

    expect(events.slice(-2)).toEqual(['store removed', 'copy removed']);
    expect(lines).toEqual([
      expect.stringContaining('closing the sandbox took longer than 0.02 s'),
      'run site (reviewer): the sandbox run stays declared until its sandbox closes',
    ]);
  });

  it('keeps the sandbox run declared when its sandbox does not close in its time (ADR 0010)', async () => {
    const clonePath = await projectClone();
    const { options } = recordingSteps([], undefined);
    const sites = new RunSites({
      clonePath,
      ...options,
      createSandbox: async () =>
        ({ close: () => new Promise<never>(() => undefined) }) as unknown as Sandbox,
      closeTimeoutMs: 20,
      log: () => undefined,
    });

    const site = await sites.open(REVIEWER.request);
    await site.close();

    expect((await declarations(clonePath)).map(({ run }) => run['role'])).toEqual(['reviewer']);
  });

  it('withdraws the sandbox run once a sandbox late to close does close', async () => {
    const clonePath = await projectClone();
    const { options } = recordingSteps([], undefined);
    let finish = () => undefined as void;
    const sites = new RunSites({
      clonePath,
      ...options,
      createSandbox: async () =>
        ({
          close: () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        }) as unknown as Sandbox,
      closeTimeoutMs: 20,
      log: () => undefined,
    });

    const site = await sites.open(REVIEWER.request);
    await site.close();
    expect(await declarations(clonePath)).toHaveLength(1);

    finish();
    await vi.waitFor(async () => expect(await declarations(clonePath)).toEqual([]));
  });

  it('withdraws the sandbox run when its sandbox cannot be made', async () => {
    const clonePath = await projectClone();
    const { options } = recordingSteps([], undefined);
    const sites = new RunSites({
      clonePath,
      ...options,
      createSandbox: async () => {
        throw new Error('no sandbox');
      },
      log: () => undefined,
    });

    await expect(sites.open(REVIEWER.request)).rejects.toThrow('no sandbox');

    expect(await declarations(clonePath)).toEqual([]);
  });

  it('keeps going when a copy will not go, and says so', async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const { options } = recordingSteps(events, 'copy removed');
    const sites = new RunSites({
      clonePath: await projectClone(),
      ...options,
      log: (line) => lines.push(line),
    });

    const site = await sites.open(REVIEWER.request);
    await expect(site.close()).resolves.toBeUndefined();

    expect(lines).toEqual([
      'run site (reviewer): removing the copy /copies/1/clone failed: Error: copy removed failed',
    ]);
  });

  it.each(ROLES.map((role) => [role.request.role, role] as const))(
    "declares the %s site's sandbox run as its sandbox starts, and withdraws it once the sandbox is closed (ADR 0010)",
    async (_, role) => {
      const events: string[] = [];
      const { options } = recordingSteps(events, undefined);
      const clonePath = await projectClone();
      /** The declarations there were as the sandbox started, and as it closed. */
      const seen: { starting?: number; closing?: number } = {};
      const before = Date.now();
      const sites = new RunSites({
        clonePath,
        ...options,
        createSandbox: async (cwd) => {
          seen.starting = (await declarations(clonePath)).length;
          const sandbox = await options.createSandbox(cwd);
          return {
            close: async () => {
              seen.closing = (await declarations(clonePath)).length;
              return sandbox.close();
            },
          } as unknown as Sandbox;
        },
      });

      const site = await sites.open(role.request);

      const [declared, ...others] = await declarations(clonePath);
      expect(others).toEqual([]);
      expect(declared?.name).toMatch(/^[\w-]+\.json$/);
      expect(declared?.run).toEqual({
        ...role.declared,
        startedAt: expect.any(String),
        process: await processIdentity(),
        folder: null,
      });
      const startedAt = Date.parse(String(declared?.run['startedAt']));
      expect(startedAt).toBeGreaterThanOrEqual(before - 1000);
      expect(startedAt).toBeLessThanOrEqual(Date.now());
      expect(seen.starting).toBe(1);

      await site.close();
      expect(seen.closing).toBe(1);
      expect(await declarations(clonePath)).toEqual([]);
    },
  );

  it.each(
    ROLES.flatMap((role) =>
      role.steps.map((failing) => [role.request.role, failing, role] as const),
    ),
  )('leaves no declaration of a %s site when %s fails', async (_, failing, role) => {
    const { options } = recordingSteps([], failing);
    const clonePath = await projectClone();

    await expect(new RunSites({ clonePath, ...options }).open(role.request)).rejects.toThrow();

    expect(await declarations(clonePath)).toEqual([]);
  });

  it.each(['sandbox closed', 'clone withdrawn', 'store removed'])(
    "withdraws the agent's declaration when %s fails as its site closes",
    async (failing) => {
      const { options } = recordingSteps([], failing);
      const clonePath = await projectClone();
      const site = await new RunSites({ clonePath, ...options }).open(ROLES[0]!.request);

      await site.close().catch(() => undefined);

      expect(await declarations(clonePath)).toEqual([]);
    },
  );

  it('declares two sites open at once apart, and withdraws only the one that closes', async () => {
    const { options } = recordingSteps([], undefined);
    const clonePath = await projectClone();
    const sites = new RunSites({ clonePath, ...options });

    const first = await sites.open(REVIEWER.request);
    const second = await sites.open(REVIEWER.request);
    expect(await declarations(clonePath)).toHaveLength(2);

    await first.close();
    expect(await declarations(clonePath)).toHaveLength(1);
    await second.close();
    expect(await declarations(clonePath)).toEqual([]);
  });

  it("aborts the run's signal, kills its stray processes before and after its sandbox closes, and only then removes the rest (jhancarlosmj/conductor#66)", async () => {
    const events: string[] = [];
    const { options } = recordingSteps(events, undefined);
    const clonePath = await projectClone();
    const kills = new StrayKills();
    const opened: { signal?: AbortSignal } = {};
    const sites = new RunSites({
      clonePath,
      ...options,
      ...madeIn(FOLDER, {
        close: async () => {
          events.push(`sandbox closed, aborted: ${String(opened.signal?.aborted)}`);
          return {};
        },
      }),
      strays: {
        kill: async (folders) => {
          events.push(`strays of ${folders.join(', ')} killed`);
          return new Map([[FOLDER, { killed: 2, left: 1 }]]);
        },
      },
      kills,
    });

    const site = await sites.open(REVIEWER.request);
    opened.signal = site.signal;
    expect(site.signal.aborted).toBe(false);
    const [declared] = await declarations(clonePath);
    expect(declared?.run['folder']).toBe(FOLDER);
    events.length = 0;
    await site.close();

    expect(site.signal.aborted).toBe(true);
    expect(events).toEqual([
      `strays of ${FOLDER} killed`,
      'sandbox closed, aborted: true',
      `strays of ${FOLDER} killed`,
      'store removed',
      'copy removed',
    ]);
    expect(kills.all()).toEqual([
      { ticket: 5, role: 'reviewer', reviewer: 'release', killed: 4, left: 1, deadTick: false },
    ]);
    // One still alive after the kill keeps the run declared, for the sweep.
    expect(await declarations(clonePath)).toHaveLength(1);
  });

  it('kills no process for a sandbox with no folder of its own, as noSandbox() has none', async () => {
    const { options } = recordingSteps([], undefined);
    const clonePath = await projectClone();
    const sites = new RunSites({
      clonePath,
      ...options,
      strays: { kill: () => Promise.reject(new Error('listed the processes')) },
    });

    const site = await sites.open(REVIEWER.request);
    expect((await declarations(clonePath))[0]?.run['folder']).toBeNull();
    await expect(site.close()).resolves.toBeUndefined();
  });

  it('kills the stray processes of a sandbox that does not close in its time, and says so', async () => {
    const lines: string[] = [];
    const killed: string[] = [];
    const { options } = recordingSteps([], undefined);
    const sites = new RunSites({
      clonePath: await projectClone(),
      ...options,
      ...madeIn(FOLDER, { close: () => new Promise<never>(() => undefined) }),
      closeTimeoutMs: 20,
      strays: {
        kill: async (folders) => {
          killed.push(...folders);
          return new Map();
        },
      },
      log: (line) => lines.push(line),
    });

    const site = await sites.open(REVIEWER.request);
    await site.close();

    expect(killed).toEqual([FOLDER, FOLDER]);
  });

  it("fires the run's signal at once when the signal it was opened with fires, before it closes (jhancarlosmj/conductor#66)", async () => {
    const { options } = recordingSteps([], undefined);
    const sites = new RunSites({ clonePath: await projectClone(), ...options });
    const brake = new AbortController();
    const reason = new Error('the brake came on');

    const site = await sites.open(REVIEWER.request, { signal: brake.signal });
    expect(site.signal.aborted).toBe(false);
    brake.abort(reason);

    expect(site.signal.aborted).toBe(true);
    expect(site.signal.reason).toBe(reason);
    await site.close();
  });

  it("fires the run's signal at once when told to abort, as a timeout does, and keeps that reason as it closes", async () => {
    const { options } = recordingSteps([], undefined);
    const sites = new RunSites({ clonePath: await projectClone(), ...options });
    const reason = new Error('pnpm fetch took longer than 1 s');

    const site = await sites.open(REVIEWER.request);
    site.abort(reason);

    expect(site.signal.aborted).toBe(true);
    await site.close();
    expect(site.signal.reason).toBe(reason);
  });

  it('fails to open, leaving nothing, when the signal it is opened with has fired already', async () => {
    const events: string[] = [];
    const { options } = recordingSteps(events, undefined);
    const clonePath = await projectClone();
    const sites = new RunSites({ clonePath, ...options });
    const brake = new AbortController();
    brake.abort(new Error('the brake came on'));

    await expect(sites.open(REVIEWER.request, { signal: brake.signal })).rejects.toThrow(
      'the brake came on',
    );
    expect(events).toEqual([]);
    expect(await declarations(clonePath)).toEqual([]);
  });

  it('records the folder as the provider makes it, before any command runs in the sandbox', async () => {
    const { options } = recordingSteps([], undefined);
    const clonePath = await projectClone();
    const seen: unknown[] = [];
    const made = madeIn(FOLDER, { close: async () => ({}) });
    const sites = new RunSites({
      clonePath,
      ...options,
      provider: made.provider,
      createSandbox: async (cwd, provider) => {
        const sandbox = await made.createSandbox(cwd, provider);
        // What Sandcastle would run first, once its provider has made the sandbox.
        seen.push((await declarations(clonePath))[0]?.run['folder']);
        return sandbox;
      },
      strays: { kill: async () => new Map() },
    });

    const site = await sites.open(REVIEWER.request);

    expect(seen).toEqual([FOLDER]);
    await site.close();
  });

  it('closes the sandbox and starts nothing in it when its folder cannot be recorded (ADR 0020)', async () => {
    const events: string[] = [];
    const { options } = recordingSteps(events, undefined);
    const clonePath = await projectClone();
    let commands = 0;
    const sites = new RunSites({
      clonePath,
      ...options,
      provider: () =>
        ({
          name: 'fake',
          create: async () => ({
            sandboxHomedir: `${FOLDER}/home`,
            worktreePath: '/w',
            close: async () => void events.push('made sandbox closed'),
          }),
        }) as unknown as SandboxProvider,
      createSandbox: async (_, provider) => {
        await (provider as unknown as { create(options: object): Promise<unknown> }).create({});
        commands += 1;
        return {} as Sandbox;
      },
      runs: {
        declare: async () => ({
          recordFolder: () => Promise.reject(new Error('disk full')),
          withdraw: async () => void events.push('run withdrawn'),
        }),
      },
      strays: { kill: async () => new Map() },
    });

    await expect(sites.open(REVIEWER.request)).rejects.toThrow('disk full');

    expect(commands).toBe(0);
    expect(events).toContain('made sandbox closed');
    expect(events.indexOf('made sandbox closed')).toBeLessThan(events.indexOf('run withdrawn'));
  });

  it('records no folder for a sandbox whose home is none of its own, as the host home under noSandbox()', async () => {
    const { options } = recordingSteps([], undefined);
    const clonePath = await projectClone();
    const sites = new RunSites({
      clonePath,
      ...options,
      ...madeIn(homedir(), { close: async () => ({}) }, homedir()),
      strays: { kill: () => Promise.reject(new Error('listed the processes')) },
    });

    const site = await sites.open(REVIEWER.request);
    expect((await declarations(clonePath))[0]?.run['folder']).toBeNull();
    await expect(site.close()).resolves.toBeUndefined();
  });

  describe('with toolchains (jhancarlosmj/conductor#82)', () => {
    /** The roles whose sandbox gets a copy of the toolchains of its own. */
    const GETS = ['agent', 'reviewer', 'walk-stack'];
    const COPY = { folder: '/toolchains/runs/1-ab', path: ['/toolchains/runs/1-ab/0/flutter/bin'] };

    /** The project's toolchains, each step written down in `events`, the one named `failing` throwing. */
    const recordingToolchains = (events: string[], failing?: string): ToolchainCopies => {
      const step = async (name: string) => {
        events.push(name);
        if (name === failing) throw new Error(`${name} failed`);
      };
      return {
        check: () => step('toolchains checked'),
        copy: async () => {
          await step('toolchains copied');
          return { ...COPY, remove: () => step('toolchains removed') };
        },
      };
    };

    it.each(ROLES.map((role) => [role.request.role, role] as const))(
      'gives the %s site a copy of its own only when its role gets one, removed once its sandbox is closed',
      async (name, role) => {
        const events: string[] = [];
        const { options, provided } = recordingSteps(events, undefined);
        const sites = new RunSites({
          clonePath: await projectClone(),
          ...options,
          toolchains: recordingToolchains(events),
        });

        const site = await sites.open(role.request);
        await site.close();

        const gets = GETS.includes(name);
        expect(SITE_ROLES[name].toolchains).toBe(gets);
        expect(provided[0]?.toolchains).toEqual(gets ? COPY : undefined);
        expect(events.filter((event) => event.startsWith('toolchains'))).toEqual(
          gets ? ['toolchains checked', 'toolchains copied', 'toolchains removed'] : [],
        );
        if (!gets) return;
        // Checked before anything is made, copied after the store, removed after the sandbox closed.
        const at = (event: string) => events.indexOf(event);
        const made = events.filter(
          (event) => event.startsWith('copy made') || event.startsWith('clone of'),
        );
        expect(at('toolchains checked')).toBeLessThan(at(made[0] ?? ''));
        const store = events.find((event) => event.startsWith('store copied')) ?? '';
        expect(at('toolchains copied')).toBeGreaterThan(at(store));
        expect(at('toolchains removed')).toBeGreaterThan(at('sandbox closed'));
      },
    );

    it.each(GETS)(
      'opens no %s site, and makes nothing for it, when a toolchain cannot be copied',
      async (name) => {
        const events: string[] = [];
        const { options, provided } = recordingSteps(events, undefined);
        const role = ROLES.find(({ request }) => request.role === name)!;
        const sites = new RunSites({
          clonePath: await projectClone(),
          ...options,
          toolchains: recordingToolchains(events, 'toolchains checked'),
        });

        await expect(sites.open(role.request)).rejects.toThrow('toolchains checked failed');

        expect(events.at(-1)).toBe('toolchains checked');
        expect(events.filter((event) => /copy|clone|store|sandbox/.test(event))).toEqual([]);
        expect(provided).toEqual([]);
      },
    );

    it('undoes the clone and the store when the copy of the toolchains fails, and starts no sandbox', async () => {
      const events: string[] = [];
      const { options, provided } = recordingSteps(events, undefined);
      const sites = new RunSites({
        clonePath: await projectClone(),
        ...options,
        toolchains: recordingToolchains(events, 'toolchains copied'),
      });

      await expect(sites.open(REVIEWER.request)).rejects.toThrow('toolchains copied failed');

      expect(events.slice(events.indexOf('toolchains copied') + 1)).toEqual([
        'store removed',
        'copy removed',
      ]);
      expect(provided).toEqual([]);
    });
  });

  it('decides what each role gets in one table', () => {
    const grants = Object.fromEntries(
      Object.entries(SITE_ROLES).map(([role, site]) => [
        role,
        {
          token: site.token,
          ignoredFiles: site.ignoredFiles,
          store: site.store.kind,
          variables: site.variables,
          toolchains: site.toolchains,
        },
      ]),
    );
    const none = { toolchains: false };
    const toolchains = { toolchains: true };
    expect(grants).toEqual({
      agent: { token: true, ignoredFiles: true, store: 'copy', variables: true, ...toolchains },
      reviewer: { token: true, ignoredFiles: true, store: 'copy', variables: true, ...toolchains },
      triage: { token: true, ignoredFiles: false, store: 'none', variables: false, ...none },
      'walk-stack': {
        token: false,
        ignoredFiles: true,
        store: 'copy',
        variables: true,
        ...toolchains,
      },
      'walk-harness': {
        token: false,
        ignoredFiles: false,
        store: 'copy',
        variables: false,
        ...none,
      },
      'store-fill': {
        token: false,
        ignoredFiles: false,
        store: 'filled',
        variables: false,
        ...none,
      },
      'hooks-check': {
        token: false,
        ignoredFiles: false,
        store: 'none',
        variables: false,
        ...none,
      },
    });
  });
});

/** The step of closing that undoes `step`, if it makes anything. */
const undoes = (step: string): string | undefined => {
  if (step === 'copy made') return 'copy removed';
  if (step === 'clone exposed') return 'clone withdrawn';
  if (step.startsWith('store copied')) return 'store removed';
  if (step.startsWith('sandbox on')) return 'sandbox closed';
  return undefined;
};
