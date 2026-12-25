// A walk whose install cannot run (jhancarlosmj/conductor#27): the project's
// `prepare` writes a pre-commit hook into the git dir's hooks folder, which
// every sandbox gets read-only (ADR 0004), so with no hook in the project's
// clone each install in the walk fails. The tick runs the real walker on the
// stand-in project of test/walk-fixture.ts, with no sandbox but the copies'
// hooks folders read-only as seatbelt() keeps them; only the agent and the
// reviewer are scripted. test/walk-install.seatbelt.test.ts runs the same walk
// in the real sandboxes.
import { spawn, execFile } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { noSandbox } from '@ai-hero/sandcastle/sandboxes/no-sandbox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectMentionsOnlyWhenNeeded } from '../test/comment-mentions.ts';
import { GitFixture } from '../test/git-fixture.ts';
import { ScriptedRunner } from '../test/scripted-runner.ts';
import {
  APP,
  HARNESS_FILES,
  HOOK_INSTALLER,
  HOOKS_INSTALL,
  INSTALLER,
  WALK_CONFIG,
  walkFile,
} from '../test/walk-fixture.ts';
import type { AgentOutcome, ReviewRun } from './agent-runner.ts';
import type { ProjectConfig, ScreenWalkConfig } from './config.ts';
import { MemoryJournal } from './journal.ts';
import { MemoryLocks } from './lock.ts';
import { HooksChecks, hooksInstallCommand, ProjectStore, storeFill } from './pnpm-store.ts';
import { GitRepository } from './repository.ts';
import { RunSites } from './run-site.ts';
import { ScreenWalker, type LaunchChild } from './screen-walk.ts';
import { TrustedCopies } from './site-copies.ts';
import { tick } from './tick.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { trustedClone } from './trusted-clone.ts';
import { RunSiteWalkSites } from './walk-sites.ts';
import { testProject } from '../test/project-config.ts';

const execFileAsync = promisify(execFile);

const TICKET = 5;
const POLICY = {
  protectedPaths: ['.conductor/**'],
  verdictReviewer: { prompt: '.claude/agents/release-reviewer.md', model: 'claude-test' },
};
const PINNED = 99;

/** The walk, with the install that runs the project's prepare. */
const SCREEN_WALK: ScreenWalkConfig = { ...WALK_CONFIG, install: HOOKS_INSTALL };

let git: GitFixture;
let tracker: MemoryTracker;
let journal: MemoryJournal;
let runner: ScriptedRunner;
let config: ProjectConfig;

/** The walk's own process, started with no sandbox. */
const plainChild: LaunchChild = (argv, { cwd }) =>
  spawn(argv[0] ?? 'node', argv.slice(1), { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });

/**
 * The real walker on the project's trusted clone, its store filled as the
 * runner fills it, with the check of the git hooks when the project declares
 * gitHooksInstall (SandcastleRunner). No sandbox: each site's hooks folder,
 * which seatbelt() keeps read-only, is made read-only on the host instead,
 * so a write of the installer fails as it does there.
 */
const realWalker = (root: string) => {
  const locks = new MemoryLocks();
  const trusted = trustedClone(config, locks);
  const hooksChecks = new HooksChecks();
  const made: { sites?: RunSites } = {};
  const { gitHooksInstall } = config;
  const stores = new ProjectStore(
    join(root, 'pnpm'),
    locks,
    storeFill({
      clonePath: git.clone,
      trusted,
      sites: { open: (request) => (made.sites as RunSites).open(request) },
      ...(gitHooksInstall ? { gitHooksInstall } : {}),
      hooksChecks,
    }),
  );
  made.sites = new RunSites({
    clonePath: git.clone,
    copies: new TrustedCopies({ trusted, clonePath: git.clone }),
    stores,
    provider: ({ variables, gitPaths }) => {
      // Sandcastle's seatbelt() keeps the git dir's hooks read-only itself.
      for (const { hostPath } of gitPaths) {
        if (basename(hostPath) === 'logs') chmodSync(join(dirname(hostPath), 'hooks'), 0o555);
      }
      return noSandbox({ env: { ...variables } });
    },
  });
  return new ScreenWalker({
    config: SCREEN_WALK,
    root: join(root, 'walks'),
    sites: new RunSiteWalkSites(made.sites),
    launchChild: plainChild,
    log: () => undefined,
    hooksChecks,
  });
};

/** An agent that commits a stack and its walk file on its branch, in its own clone. */
const agentCommits = async ({
  ticket,
  branch,
}: {
  ticket: number;
  branch: string;
}): Promise<AgentOutcome> => {
  const sha = await (
    await git.runClone(ticket)
  ).commitOnBranch(branch, {
    'app.mjs': APP,
    'page.html': '<p>Bienvenido al panel</p>',
    'walks/5.mjs': walkFile('Bienvenido al panel'),
  });
  return { completed: true, commits: [sha], sessionId: 'session-1', report: { proofs: [] } };
};

/** A reviewer that, as a project's release-reviewer did, gives STOP on any walk it cannot judge by. */
const stopsOnInconclusive = (review: ReviewRun) => ({
  ticket: review.ticket,
  commit: review.sha,
  verdict: review.prompt.includes('inconclusive') ? 'STOP' : 'GO',
  reasons: ['El recorrido de pantallas no dio nada con lo que juzgar.'],
});

const run = () =>
  tick({
    config,
    tracker,
    runner,
    repository: new GitRepository({ ...config, locks: new MemoryLocks() }),
    journal,
  });

const conductorComments = () =>
  tracker
    .issue(TICKET)
    .comments.filter((comment) => comment.author === 'conductor')
    .map((comment) => comment.body);

// Every path a test takes is held to who its comments mention (jhancarlosmj/conductor#64).
afterEach(() => expectMentionsOnlyWhenNeeded(tracker));

beforeEach(async () => {
  git = await GitFixture.create({
    ...HARNESS_FILES,
    [HOOK_INSTALLER]: INSTALLER,
    '.conductor/policy.json': JSON.stringify(POLICY),
    '.claude/agents/release-reviewer.md': '---\nname: release-reviewer\n---\nReview.',
    'README.md': 'demo\n',
  });
  config = testProject({
    name: 'demo',
    tracker: { kind: 'github', repo: 'owner/demo' },
    clonePath: git.clone,
    baseBranch: git.base,
    branchPrefix: 'agent/',
    readyLabel: 'ready-for-agent',
    trustedAuthors: ['conductor'],
    policyPath: '.conductor/policy.json',
    pinnedIssue: PINNED,
    agent: { model: 'claude-test' },
    screenWalk: SCREEN_WALK,
  });
  tracker = new MemoryTracker('conductor');
  tracker.add({ number: PINNED });
  tracker.add({ number: TICKET, title: 'Pantalla', labels: ['ready-for-agent'] });
  journal = new MemoryJournal();
  runner = new ScriptedRunner(agentCommits, agentCommits, stopsOnInconclusive);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'conductor-walk-install-')));
  // Made as the walk starts, with the configuration as the test left it.
  runner.onScreenWalk = (walk) => realWalker(root).walk(walk);
});

// Each walk starts real processes: the installs, the stack, the harness and the walk file.
describe('a walk whose install cannot write the git hooks', { timeout: 30_000 }, () => {
  it("names the install's command, exit code and output, and leaves the ticket to a person, not a STOP", async () => {
    await run();

    expect(await run()).toEqual({ moved: [{ ticket: TICKET, state: 'needs-decision' }] });

    expect(runner.screenWalks).toHaveLength(1);
    expect(runner.reviews).toEqual([]);
    expect(runner.resumes).toEqual([]);
    const comment = conductorComments().at(-1) ?? '';
    expect(comment).toContain('`node tooling/git-hooks/install.mjs`');
    expect(comment).toMatch(/sali[óo] con 1/);
    expect(comment).toMatch(/EACCES|permission denied/);
    expect(comment).toContain('gitHooksInstall');
    expect((await journal.read(TICKET))?.verdicts).toEqual([]);
    expect((await journal.read(TICKET))?.failures ?? 0).toBe(0);
  });

  it('says what the check of the git hooks found, with the safe command, when the project declares gitHooksInstall', async () => {
    config = { ...config, gitHooksInstall: HOOKS_INSTALL };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await run();

    expect(await run()).toEqual({ moved: [{ ticket: TICKET, state: 'needs-decision' }] });

    const trusted = trustedClone(config, new MemoryLocks());
    const base = await trusted.fetchBase();
    const command = hooksInstallCommand(HOOKS_INSTALL, {
      clonePath: git.clone,
      exportBase: trusted.exportCommand(base),
    });
    const comment = conductorComments().at(-1) ?? '';
    expect(comment).toContain('(`hooks-check`) avisa');
    expect(comment).toContain(command);
    // The log had it before; now a person reads it too.
    expect(error).toHaveBeenCalledWith(expect.stringContaining(command));
    expect(runner.reviews).toEqual([]);
    error.mockRestore();
  });

  it('walks the screens once the hook is in the clone, and the reviewer judges by them', async () => {
    config = { ...config, gitHooksInstall: HOOKS_INSTALL };
    const error = vi.spyOn(console, 'error');
    // The person's one step on the host (ADR 0004), as the tick prints it.
    const trusted = trustedClone(config, new MemoryLocks());
    const exportBase = trusted.exportCommand(await trusted.fetchBase());
    await execFileAsync('/bin/sh', [
      '-c',
      hooksInstallCommand(HOOKS_INSTALL, { clonePath: git.clone, exportBase }),
    ]);
    await run();

    expect(await run()).toEqual({ moved: [] });

    expect(runner.reviews).toHaveLength(1);
    expect(runner.reviews[0]?.prompt).not.toContain('inconclusive');
    expect(runner.reviews[0]?.screens).toBeDefined();
    // The check of the hooks found them the base's, and said nothing.
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
